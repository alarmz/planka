// Global View (SPEC §3.3, ADR-0012 §6, §7): RBAC-scoped snapshot + live event stream with cursor replay.
// The snapshot is the truth for counts; events only say "something changed after seq N" and are shown in the log once.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, post, type Attention, type Dashboard as BaseDashboard, type StreamEvent } from './api';
import { AGENT_LABEL, Banner, fmt, Link, STATE_LABEL, STATES } from './common';
import { HealthBadge, NextMilestone, type NextMilestoneInfo } from './milestones';

const healthOrder = { off_track: 0, at_risk: 1, on_track: 2, inactive: 3 };
type ProjectSummary = BaseDashboard['projects'][number] & {
  health: keyof typeof healthOrder; health_reasons: string[]; next_milestone: NextMilestoneInfo | null;
};
type Dashboard = Omit<BaseDashboard, 'projects'> & { projects: ProjectSummary[] };

function byHealth(a: ProjectSummary, b: ProjectSummary) {
  return healthOrder[a.health] - healthOrder[b.health]
    || (b.last_updated ? Date.parse(b.last_updated) : -Infinity) - (a.last_updated ? Date.parse(a.last_updated) : -Infinity);
}

type StreamState = 'connecting' | 'live' | 'reconnecting' | 'resync';
type Filters = { project_id: string; state: string; priority: string; agent_id: string; owner: string };
const NO_FILTER: Filters = { project_id: '', state: '', priority: '', agent_id: '', owner: '' };
const AGENT_PAGE = 20; // the overview lists agents a page at a time (UI-003); the Agent 群組 page has the full list
const STALL_MS = 5000; // server pings every 2 s; silence longer than this means the connection is gone

function query(f: Filters): string {
  const q = new URLSearchParams(Object.entries(f).filter(([, v]) => v !== ''));
  const s = q.toString();
  return s ? `?${s}` : '';
}

/** Snapshot + stream. Cursor only moves forward; 410 (expired) or `revoked` → resync from a new snapshot. */
function useLiveDashboard(filters: Filters) {
  const [snap, setSnap] = useState<Dashboard | null>(null);
  const [all, setAll] = useState<Dashboard | null>(null); // unfiltered, for the filter choices
  const [error, setError] = useState<ApiError | null>(null);
  const [stream, setStream] = useState<StreamState>('connecting');
  const [seq, setSeq] = useState(0);
  const [log, setLog] = useState<StreamEvent[]>([]);
  const cursor = useRef<number | null>(null);
  const seen = useRef(new Set<string>());
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const refreshTimer = useRef<number | undefined>(undefined);

  const loadSnapshot = useCallback(async () => {
    const [d, u] = await Promise.all([api<Dashboard>(`/dashboard${query(filtersRef.current)}`), api<Dashboard>('/dashboard')]);
    setSnap(d);
    setAll(u);
    setError(null);
    return Math.min(d.snapshot_version, u.snapshot_version);
  }, []);

  // Coalesce refreshes without starving them: the first event arms one timer (never re-armed by later events), at most one
  // load is in flight, and events that arrive during a load trigger exactly one more load afterwards. A plain debounce
  // never fired while events kept arriving < 250 ms apart (S3 GREEN run 36d68238, P3-006).
  const loading = useRef(false);
  const dirty = useRef(false);
  const scheduleRefresh = useCallback(() => {
    if (loading.current) { dirty.current = true; return; }
    if (refreshTimer.current !== undefined) return;
    refreshTimer.current = window.setTimeout(() => {
      refreshTimer.current = undefined;
      loading.current = true;
      loadSnapshot().catch((e) => setError(e as ApiError)).finally(() => {
        loading.current = false;
        if (dirty.current) { dirty.current = false; scheduleRefresh(); }
      });
    }, 250);
  }, [loadSnapshot]);

  useEffect(() => { scheduleRefresh(); }, [filters, scheduleRefresh]);

  useEffect(() => {
    let alive = true;
    let ctl: AbortController | null = null;
    let retry: number | undefined;
    const advance = (n: number) => {
      if (cursor.current === null || n > cursor.current) cursor.current = n;
      setSeq(cursor.current);
    };
    const resync = async (why: StreamState) => {
      setStream(why);
      const v = await loadSnapshot();
      advance(v);
    };
    const connect = async () => {
      if (!alive) return;
      ctl = new AbortController();
      const mine = ctl;
      let stall: number | undefined;
      const arm = () => { window.clearTimeout(stall); stall = window.setTimeout(() => mine.abort(), STALL_MS); };
      try {
        if (cursor.current === null) await resync('connecting');
        arm();
        const res = await fetch(`/api/v1/events?cursor=${cursor.current}`, { signal: mine.signal, credentials: 'same-origin' });
        if (res.status === 401) { window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname)}`); return; }
        if (res.status === 410) { window.clearTimeout(stall); await resync('resync'); return schedule(0); }
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        setStream('live');
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          arm();
          buf += dec.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, i);
            buf = buf.slice(i + 2);
            if (!frame.trim() || frame.startsWith(':')) continue;
            const f: Record<string, string> = {};
            for (const ln of frame.split('\n')) {
              const k = ln.indexOf(':');
              if (k > 0) f[ln.slice(0, k)] = (f[ln.slice(0, k)] ?? '') + ln.slice(k + 1).trimStart();
            }
            if (f.event === 'revoked') { window.clearTimeout(stall); mine.abort(); await resync('resync'); return schedule(0); }
            if (!f.id || !f.data) continue;
            const ev = JSON.parse(f.data) as StreamEvent;
            if (seen.current.has(ev.event_id) || (cursor.current !== null && ev.seq <= cursor.current)) continue; // never twice, never backwards
            seen.current.add(ev.event_id);
            advance(ev.seq);
            setLog((l) => [...l, ev].slice(-100));
            scheduleRefresh();
          }
        }
        throw new Error('stream ended');
      } catch {
        window.clearTimeout(stall);
        if (!alive) return;
        setStream('reconnecting');
        schedule(1500);
      }
    };
    const schedule = (ms: number) => { window.clearTimeout(retry); if (alive) retry = window.setTimeout(() => { void connect(); }, ms); };
    const offline = () => { ctl?.abort(); };
    window.addEventListener('offline', offline);
    void connect();
    return () => { alive = false; ctl?.abort(); window.clearTimeout(retry); window.removeEventListener('offline', offline); };
  }, [loadSnapshot, scheduleRefresh]);

  return { snap, all, error, stream, seq, log, refresh: scheduleRefresh };
}

const STREAM_LABEL: Record<StreamState, string> = { connecting: '連線中…', live: '即時更新中', reconnecting: '連線中斷，重新連線中…', resync: '重新同步快照…' };

export function Overview({ go }: { go: (p: string) => void }) {
  const [filters, setFilters] = useState<Filters>(NO_FILTER);
  const { snap, all, error, stream, seq, log, refresh } = useLiveDashboard(filters);
  const [msg, setMsg] = useState<string | null>(null);
  const set = (k: keyof Filters) => (e: { target: { value: string } }) => setFilters((f) => ({ ...f, [k]: e.target.value }));
  const act = async (fn: () => Promise<unknown>) => {
    setMsg(null);
    try { await fn(); } catch (e) { setMsg(`操作失敗：${(e as ApiError).message}`); }
    refresh();
  };
  return (
    <section>
      <div className="overview-head">
        <h2>總覽</h2>
        <span className={`sync sync-${stream === 'live' ? 'live' : 'stale'}`} data-testid="sse-state" data-state={stream} data-seq={seq}>
          <span className="dot" />{STREAM_LABEL[stream]}
        </span>
      </div>
      {(msg || error) && <Banner text={msg ?? (error!.status === 0 ? 'Engine 目前無法連線，顯示的資料可能已過期。' : `載入失敗（${error!.code}）`)} />}
      <div className="card filters">
        <label>專案<select data-testid="filter-project" value={filters.project_id} onChange={set('project_id')}>
          <option value="">全部</option>{(all?.projects ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <label>狀態<select data-testid="filter-state" value={filters.state} onChange={set('state')}>
          <option value="">全部</option>{STATES.map((s) => <option key={s} value={s}>{STATE_LABEL[s]}</option>)}</select></label>
        <label>優先度<select data-testid="filter-priority" value={filters.priority} onChange={set('priority')}>
          <option value="">全部</option>{[0, 1, 2, 3, 4].map((p) => <option key={p} value={String(p)}>P{p}</option>)}</select></label>
        <label>Agent<select data-testid="filter-agent" value={filters.agent_id} onChange={set('agent_id')}>
          <option value="">全部</option>{(all?.agents ?? []).map((a) => <option key={a.id} value={a.id}>{a.unix_user}（{a.id.slice(0, 8)}）</option>)}</select></label>
        <label>Owner<input data-testid="filter-owner" value={filters.owner} placeholder="帳號" onChange={set('owner')} /></label>
      </div>
      {!snap ? <p className="muted">載入中…</p> : (
        <table className="card table" style={{ overflow: 'visible' }}>
          <thead><tr>
            <th style={{ borderTopLeftRadius: 7 }}>專案</th><th>下一個里程碑</th><th>進度</th>
            <th>各狀態任務數</th><th>最後更新</th><th style={{ borderTopRightRadius: 7 }} />
          </tr></thead>
          <tbody>
            {[...snap.projects].sort(byHealth).map((p) => {
              const ratio = p.progress_denominator ? p.progress_numerator / p.progress_denominator : null;
              return (
                <tr key={p.id} data-testid="dashboard-project" data-project-id={p.id} data-progress={ratio === null ? 'NA' : String(ratio)}
                  data-done={p.progress_numerator} data-scope={p.progress_denominator}>
                  <td className="wrap" style={{ overflowWrap: 'anywhere' }}>
                    <HealthBadge health={p.health} reasons={p.health_reasons} /> <strong>{p.name}</strong><div className="muted small">{p.role}</div></td>
                  <td className="wrap" style={{ overflowWrap: 'anywhere', maxWidth: '14rem' }}><NextMilestone m={p.next_milestone} /></td>
                  <td>{ratio === null ? <span title="沒有已核准的任務範圍">N/A</span>
                    : <span title={`${p.progress_numerator} / ${p.progress_denominator}`}>{Math.round(ratio * 100)}%（{p.progress_numerator}/{p.progress_denominator}）</span>}</td>
                  <td className="counts">
                    {STATES.map((s) => {
                      const n = p.counts[s] ?? 0;
                      const to = `/tasks?project_id=${p.id}&state=${s}`; // PM-2: the number opens the task page with that filter
                      return n === 0
                        ? <span key={s} data-testid="state-count" data-project-id={p.id} data-state={s} data-count={0} className={`pill st-${s} zero`}>{STATE_LABEL[s]} 0</span>
                        : <a key={s} href={to} data-testid="state-count" data-project-id={p.id} data-state={s} data-count={n}
                            className={`pill st-${s} pm-count-link`} title={`查看「${STATE_LABEL[s]}」的任務`}
                            onClick={(e) => { if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; e.preventDefault(); go(to); }}>{STATE_LABEL[s]} {n}</a>;
                    })}
                  </td>
                  <td>{fmt(p.last_updated)}</td>
                  <td>
                    <Link to={`/projects/${p.id}/graph`} go={go} testid="open-graph">依賴圖</Link>{' · '}
                    <Link to={`/projects/${p.id}/specs`} go={go}>規格</Link>{' · '}
                    <Link to={`/projects/${p.id}/repository`} go={go} testid="open-repository">Repository</Link>
                  </td>
                </tr>
              );
            })}
            {snap.projects.length === 0 && <tr><td colSpan={6} className="muted">
              {query(filters) ? '沒有符合的專案。請調整篩選條件。' : '你目前沒有任何專案的權限。'}
            </td></tr>}
          </tbody>
        </table>
      )}
      <h3>需要處理</h3>
      <AttentionTable items={snap?.attention ?? []} go={go} act={act} />
      <h3>Agent</h3>
      <AgentTable agents={snap?.agents ?? null} />
      <h3>最近事件</h3>
      <ol className="card events">
        {log.map((e) => (
          <li key={e.event_id} data-testid="event-row" data-event-id={e.event_id} data-seq={e.seq}>
            <code>#{e.seq}</code> {e.type} <span className="muted small">{fmt(e.occurred_at)}</span>
          </li>
        ))}
        {log.length === 0 && <li className="muted">連線後的新事件會出現在這裡</li>}
      </ol>
    </section>
  );
}

function AgentTable({ agents }: { agents: Dashboard['agents'] | null }) {
  const [page, setPage] = useState(0);
  const total = agents?.length ?? 0;
  const pages = Math.max(1, Math.ceil(total / AGENT_PAGE));
  const at = Math.min(page, pages - 1); // the list can shrink under a live refresh
  const shown = (agents ?? []).slice(at * AGENT_PAGE, (at + 1) * AGENT_PAGE);
  return (
    <>
      <table className="card table">
        <thead><tr><th>帳號</th><th>狀態</th><th>能力</th><th>目前 attempt</th><th>最後心跳</th></tr></thead>
        <tbody>
          {shown.map((a) => (
            <tr key={a.id} data-testid="overview-agent" data-agent-id={a.id} data-state={a.state}>
              <td>{a.unix_user} <code className="muted">{a.id.slice(0, 8)}</code></td><td>{AGENT_LABEL[a.state] ?? a.state}</td><td>{a.capabilities.join(', ')}</td>
              <td><code>{a.current_attempt_id?.slice(0, 8) ?? '—'}</code></td><td>{fmt(a.heartbeat_at)}</td>
            </tr>
          ))}
          {agents && total === 0 && <tr><td colSpan={5} className="muted">沒有可見的 agent</td></tr>}
        </tbody>
      </table>
      {total > AGENT_PAGE && (
        <div className="pager" data-testid="agent-pager">
          <button className="secondary" data-testid="agent-page-prev" disabled={at === 0} onClick={() => setPage(at - 1)}>上一頁</button>
          <span className="muted small" data-testid="agent-page-info">第 {at + 1} / {pages} 頁，共 {total} 個</span>
          <button className="secondary" data-testid="agent-page-next" disabled={at >= pages - 1} onClick={() => setPage(at + 1)}>下一頁</button>
        </div>
      )}
    </>
  );
}

const ATTENTION_KIND: Record<NonNullable<Attention['kind']>, string> = {
  fault: '系統異常', question: '等你回答', pin_wait: '指定的 agent 無法接手',
};

export function AttentionTable({ items, go, act }: { items: Attention[]; go: (p: string) => void; act: (fn: () => Promise<unknown>) => Promise<void> }) {
  const [kind, setKind] = useState('');
  const shown = kind ? items.filter((item) => (item.kind ?? 'fault') === kind) : items;
  return (
    <>
      <div className="controls">
        <label>類別<select data-testid="attention-kind-filter" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">全部</option>
          {Object.entries(ATTENTION_KIND).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
      </div>
      <table className="card table attention-table">
        <thead><tr><th>嚴重度</th><th>內容</th><th>次數</th><th>狀態</th><th>最後發生</th><th>證據</th><th /><th scope="col">類別</th></tr></thead>
        <tbody>
          {shown.map((x) => (
            <tr key={x.id} data-testid="attention-row" data-dedup-key={x.dedup_key} data-state={x.state} data-occurrences={x.occurrences}>
              <td>{x.severity}</td>
              <td className="wrap">{x.message}<div className="muted small"><code>{x.dedup_key}</code></div></td>
              <td>{x.occurrences}</td>
              <td>{x.state === 'open' ? '未處理' : x.state === 'acked' ? '已確認（尚未解決）' : `已解決${x.resolution ? `：${x.resolution}` : ''}`}</td>
              <td>{fmt(x.last_seen_at ?? x.created_at)}</td>
              <td>
                {x.links.task_id && <Link to={`/tasks/${x.links.task_id}`} go={go} testid="attention-link">任務</Link>}
                {x.links.agent_id && <>{' '}<Link to="/agents" go={go} testid="attention-link">Agent</Link></>}
              </td>
              <td>
                {x.state === 'open' && <button data-testid="attention-ack" onClick={() => act(() => post(`/attentions/${x.id}/ack`, {}))}>確認</button>}{' '}
                {x.state !== 'resolved' && <button data-testid="attention-resolve" onClick={() => act(() => post(`/attentions/${x.id}/resolve`, { reason: '已處理' }))}>解決</button>}
              </td>
              <td data-testid="attention-kind" data-kind={x.kind ?? 'fault'}>{ATTENTION_KIND[x.kind ?? 'fault']}</td>
            </tr>
          ))}
          {shown.length === 0 && <tr><td colSpan={8} className="muted">{kind ? '此類別沒有待處理事項' : '目前沒有待處理事項'}</td></tr>}
        </tbody>
      </table>
    </>
  );
}
