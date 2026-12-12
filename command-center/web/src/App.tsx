// Command Center web shell (W5/W7, ADR-0010 §7): login, project list, task detail, test-run page.
// data-testid / data-state attributes carry raw enums for tests; visible text is zh-TW.
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError, post, type Agent, type Attempt, type Attention, type Project, type Sync, type Task, type TestRun } from './api';

const STATE_LABEL: Record<string, string> = {
  DRAFT: '草稿', WAIT_APPROVAL: '待核准', BLOCKED: '受阻', READY: '可派工', LEASED: '已指派', RUNNING: '執行中',
  REVIEW_QUEUED: '等待審查', REVIEWING: '審查中', VALIDATION_QUEUED: '等待驗證', VALIDATING: '驗證中', MERGE_PENDING: '等待合併',
  DONE: '完成', HOLD: '暫停', CANCEL_REQUESTED: '取消中', CANCELED: '已取消', RECOVERY_PENDING: '復原中', NEEDS_ATTENTION: '需處理',
  FAILED: '失敗',
};
const ATTEMPT_LABEL: Record<string, string> = {
  queued: '排隊中', leased: '已指派', running: '執行中', succeeded: '成功', failed: '失敗', canceled: '已取消', recovery_pending: '復原中',
};
const AGENT_LABEL: Record<string, string> = {
  idle: '閒置', online: '在線', busy: '工作中', draining: '排空中', disabled: '已停用', offline: '離線', auth_required: '需重新認證',
  quarantined: '已隔離',
};
const WAIT_LABEL: Record<string, string> = {
  capability_unavailable: '沒有具備所需能力且有權限的 agent', pinned_agent_unavailable: '指定的 agent 無法執行此專案的任務',
  project_concurrency_limit: '已達專案同時執行上限', retry_backoff: '重試退避中', no_idle_agent: '沒有閒置的 agent',
};
const CANCELABLE = new Set(['DRAFT', 'WAIT_APPROVAL', 'BLOCKED', 'READY', 'HOLD', 'LEASED', 'RUNNING']);
const ASSIGNABLE = new Set(['DRAFT', 'WAIT_APPROVAL', 'HOLD', 'READY']);
const SYNC_LABEL: Record<Sync['state'], string> = { live: '已同步', stale: '資料可能過期', offline: 'Engine 離線' };

const fmt = (ts: string | null | undefined) => (ts ? new Date(ts).toLocaleString('zh-TW', { hour12: false }) : '—');

// ------------------------------------------------------------------ routing
function usePath(): [string, (p: string) => void] {
  const [path, setPath] = useState(window.location.pathname);
  useEffect(() => {
    const on = () => setPath(window.location.pathname);
    window.addEventListener('popstate', on);
    return () => window.removeEventListener('popstate', on);
  }, []);
  const go = useCallback((p: string) => { window.history.pushState(null, '', p); setPath(p); }, []);
  return [path, go];
}

function usePoll<T>(fn: () => Promise<T>, ms: number, deps: unknown[]): { data?: T; error?: ApiError } {
  const [state, setState] = useState<{ data?: T; error?: ApiError }>({});
  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const data = await fn();
        if (alive) setState({ data });
      } catch (e) {
        if (alive) setState((s) => ({ data: (e as ApiError).status === 0 ? s.data : undefined, error: e as ApiError }));
        if ((e as ApiError).status === 401) { window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname)}`); return; }
        if ((e as ApiError).status === 403 || (e as ApiError).status === 404) return; // denial is final: stop polling
      }
      if (alive) timer = window.setTimeout(tick, ms);
    };
    void tick();
    return () => { alive = false; window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return state;
}

// ------------------------------------------------------------------ shell
function SyncStatus() {
  const [sync, setSync] = useState<{ state: Sync['state']; at: string | null }>({ state: 'stale', at: null });
  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const s = await api<Sync>('/sync/status');
        if (alive) setSync({ state: s.state, at: s.last_reconciled_at });
      } catch (e) {
        if (alive) setSync((p) => ({ state: (e as ApiError).status === 0 ? 'offline' : 'stale', at: p.at }));
      }
      if (alive) timer = window.setTimeout(tick, 2000);
    };
    void tick();
    return () => { alive = false; window.clearTimeout(timer); };
  }, []);
  return (
    <span className={`sync sync-${sync.state}`} data-testid="sync-status" data-state={sync.state} title={`最後對帳：${fmt(sync.at)}`}>
      <span className="dot" />{SYNC_LABEL[sync.state]}
    </span>
  );
}

function Shell({ children, go }: { children: ReactNode; go: (p: string) => void }) {
  const logout = async () => { await api('/auth/logout', { method: 'POST' }).catch(() => undefined); window.location.assign('/login'); };
  return (
    <div className="app">
      <header className="top">
        <a className="brand" href="/projects" onClick={(e) => { e.preventDefault(); go('/projects'); }}>Command Center</a>
        <nav className="nav">
          <a href="/projects" onClick={(e) => { e.preventDefault(); go('/projects'); }}>專案</a>
          <a href="/agents" onClick={(e) => { e.preventDefault(); go('/agents'); }}>Agent 群組</a>
        </nav>
        <div className="top-right"><SyncStatus /><button className="link" onClick={logout}>登出</button></div>
      </header>
      <main>{children}</main>
    </div>
  );
}

function Denied({ error }: { error: ApiError }) {
  const msg = error.status === 404 || error.status === 403 ? '找不到此資源，或你沒有此專案的權限。'
    : error.status === 0 ? 'Engine 目前無法連線，顯示的資料可能已過期。' : `載入失敗（${error.code}）`;
  return <div className="banner error" role="alert" data-testid="error-banner">{msg}</div>;
}

// ------------------------------------------------------------------ pages
function Login() {
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setErr(null);
    try {
      await api('/auth/login', { method: 'POST', body: JSON.stringify({ username: f.get('username'), password: f.get('password') }) });
      const next = new URLSearchParams(window.location.search).get('next');
      window.location.assign(next && next.startsWith('/') && !next.startsWith('//') ? next : '/projects');
    } catch (ex) {
      setErr((ex as ApiError).status === 429 ? '嘗試次數過多，請稍後再試。' : '帳號或密碼錯誤。');
      setBusy(false);
    }
  };
  return (
    <div className="login-wrap">
      <form className="card login" data-testid="login-form" onSubmit={submit}>
        <h1>Command Center</h1>
        <p className="muted">以 Command Center 帳號登入（與 Planka 帳號分開）。</p>
        <label>帳號<input name="username" type="text" autoComplete="username" required /></label>
        <label>密碼<input name="password" type="password" autoComplete="current-password" required /></label>
        {err && <div className="banner error" role="alert">{err}</div>}
        <button type="submit" disabled={busy}>{busy ? '登入中…' : '登入'}</button>
      </form>
    </div>
  );
}

function Projects({ go }: { go: (p: string) => void }) {
  const { data, error } = usePoll(() => api<{ items: Project[] }>('/projects'), 5000, []);
  const [open, setOpen] = useState<string | null>(null);
  const tasks = usePoll(() => (open ? api<{ items: Task[] }>(`/projects/${open}/tasks`) : Promise.resolve({ items: [] as Task[] })), 5000, [open]);
  if (error && !data) return <Denied error={error} />;
  return (
    <section>
      <h2>專案</h2>
      {!data ? <p className="muted">載入中…</p> : data.items.length === 0 ? <p className="muted">你目前沒有任何專案的權限。</p> : (
        <ul className="list">
          {data.items.map((p) => (
            <li key={p.id} className="card">
              <button className="row-btn" onClick={() => setOpen(open === p.id ? null : p.id)}>
                <strong>{p.name}</strong>
                <span className="muted">{Object.entries(p.counts).map(([s, n]) => `${STATE_LABEL[s] ?? s} ${n}`).join('・') || '尚無任務'}</span>
              </button>
              {open === p.id && (
                <ul className="tasks">
                  {(tasks.data?.items ?? []).map((t) => (
                    <li key={t.id}>
                      <a href={`/projects/${p.id}/tasks/${t.id}`} onClick={(e) => { e.preventDefault(); go(`/projects/${p.id}/tasks/${t.id}`); }}>{t.title}</a>
                      <span className={`pill st-${t.state}`}>{STATE_LABEL[t.state] ?? t.state}</span>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function RunRow({ r, go }: { r: TestRun; go: (p: string) => void }) {
  return (
    <tr data-testid="run-row" data-run-id={r.run_id} data-commit-sha={r.commit_sha} data-status={r.status}>
      <td><a href={`/test-runs/${r.run_id}`} onClick={(e) => { e.preventDefault(); go(`/test-runs/${r.run_id}`); }}><code>{r.run_id.slice(0, 8)}</code></a></td>
      <td><span className={`pill run-${r.status}`}>{r.status}</span></td>
      <td><code title={r.commit_sha}>{r.commit_sha.slice(0, 12)}</code></td>
      <td>{r.stage ?? '—'}</td>
      <td className="muted">{r.case_ids.join(', ')}</td>
    </tr>
  );
}

function TaskPage({ taskId, go }: { taskId: string; go: (p: string) => void }) {
  const task = usePoll(() => api<Task>(`/tasks/${taskId}`), 2000, [taskId]);
  const denied = task.error && (task.error.status === 403 || task.error.status === 404);
  const attempts = usePoll(() => (denied ? Promise.resolve({ items: [] as Attempt[] }) : api<{ items: Attempt[] }>(`/tasks/${taskId}/attempts`)), 2000, [taskId, denied]);
  const runs = usePoll(() => (denied ? Promise.resolve({ items: [] as TestRun[] }) : api<{ items: TestRun[] }>(`/tasks/${taskId}/test-runs`)), 5000, [taskId, denied]);
  if (denied) return <Denied error={task.error!} />;
  const t = task.data;
  if (!t) return task.error ? <Denied error={task.error} /> : <p className="muted">載入中…</p>;
  const active = attempts.data?.items.find((a) => a.lease_active);
  const rows = [...(attempts.data?.items ?? [])].sort((a, b) => a.seq - b.seq);
  return (
    <section>
      {task.error?.status === 0 && <Denied error={task.error} />}
      <TaskControls t={t} />
      <div className="card head">
        <div>
          <p className="muted small">任務</p>
          <h2>{t.title}</h2>
          <p className="muted small"><code>{t.id}</code></p>
        </div>
        <div className="kv">
          <div><span className="muted">狀態</span><span className={`pill big st-${t.state}`} data-testid="task-state" data-state={t.state}>{STATE_LABEL[t.state] ?? t.state}</span></div>
          <div><span className="muted">版本</span><span data-testid="task-version">{t.version}</span></div>
          <div><span className="muted">租約</span><span data-testid="lease-state" data-state={active ? 'active' : 'none'}>
            {active ? `有效（epoch ${active.lease_epoch}）` : '無'}</span></div>
          <div><span className="muted">Planka 卡片</span><span>{t.planka_card_id ?? '投影中…'}</span></div>
          {t.pinned_agent && <div><span className="muted">指定 agent</span><code>{t.pinned_agent.slice(0, 8)}</code></div>}
          {t.state === 'READY' && t.wait_reason && <div><span className="muted">等待原因</span>
            <span data-testid="wait-reason" data-reason={t.wait_reason}>{WAIT_LABEL[t.wait_reason] ?? t.wait_reason}</span></div>}
          {t.state === 'READY' && t.not_before && <div><span className="muted">下次可重試</span>
            <span data-testid="retry-at" data-at={t.not_before}>{fmt(t.not_before)}</span></div>}
        </div>
      </div>
      <h3>執行紀錄</h3>
      <table className="card table">
        <thead><tr><th>#</th><th>階段</th><th>狀態</th><th>Agent</th><th>Epoch</th><th>結束碼</th><th>失敗分類</th><th>開始</th><th>結束</th></tr></thead>
        <tbody>
          {rows.map((a) => (
            <tr key={a.id} data-testid="attempt-row" data-state={a.state} data-failure-class={a.failure_class ?? ''}>
              <td>{a.seq}</td><td>{a.stage_kind}</td>
              <td><span className={`pill at-${a.state}`}>{ATTEMPT_LABEL[a.state] ?? a.state}</span></td>
              <td><code>{a.agent_id?.slice(0, 8) ?? '—'}</code></td><td>{a.lease_epoch ?? '—'}</td>
              <td>{a.exit_code ?? '—'}</td><td>{a.failure_class ?? '—'}</td><td>{fmt(a.started_at)}</td><td>{fmt(a.finished_at)}</td>
            </tr>
          ))}
          {attempts.data && attempts.data.items.length === 0 && <tr><td colSpan={9} className="muted">尚未派工</td></tr>}
        </tbody>
      </table>
      <h3>測試執行</h3>
      <table className="card table">
        <thead><tr><th>Run</th><th>結果</th><th>Commit</th><th>階段</th><th>案例</th></tr></thead>
        <tbody>
          {(runs.data?.items ?? []).map((r) => <RunRow key={r.run_id} r={r} go={go} />)}
          {runs.data && runs.data.items.length === 0 && <tr><td colSpan={5} className="muted">尚無測試執行</td></tr>}
        </tbody>
      </table>
    </section>
  );
}

function TaskControls({ t }: { t: Task }) {
  const agents = usePoll(() => api<{ items: Agent[] }>('/agents'), 10000, []);
  const [pick, setPick] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const run = async (body: Record<string, unknown>) => {
    setMsg(null);
    try {
      const cur = await api<Task>(`/tasks/${t.id}`);
      const r = await post<{ status: string; state: string }>(`/tasks/${t.id}/commands`, { ...body, expected_version: cur.version });
      setMsg(r.status === 'requested' ? '已送出取消要求，等待 runner 確認停止。' : '已完成。');
    } catch (e) {
      setMsg(`操作失敗：${(e as ApiError).message}`);
    }
  };
  return (
    <div className="card controls">
      {ASSIGNABLE.has(t.state) && (
        <span>
          <select data-testid="task-assign-select" value={pick} onChange={(e) => setPick(e.target.value)}>
            <option value="">選擇 agent…</option>
            {(agents.data?.items ?? []).map((a) => <option key={a.id} value={a.id}>{a.unix_user}（{a.id.slice(0, 8)}）</option>)}
          </select>
          <button data-testid="task-assign" disabled={!pick} onClick={() => run({ command: 'assign', agent_id: pick })}>指定</button>
        </span>
      )}
      {CANCELABLE.has(t.state) && <button className="danger" data-testid="task-cancel" onClick={() => run({ command: 'cancel' })}>取消任務</button>}
      {msg && <span className="muted small" role="status">{msg}</span>}
    </div>
  );
}

function AgentsPage() {
  const [tick, setTick] = useState(0);
  const agents = usePoll(() => api<{ items: Agent[] }>('/agents'), 2000, [tick]);
  const alerts = usePoll(() => api<{ items: Attention[] }>('/attentions'), 3000, [tick]);
  const [msg, setMsg] = useState<string | null>(null);
  const act = async (fn: () => Promise<unknown>) => {
    setMsg(null);
    try { await fn(); } catch (e) { setMsg(`操作失敗：${(e as ApiError).message}`); }
    setTick((n) => n + 1);
  };
  if (agents.error && !agents.data) return <Denied error={agents.error} />;
  return (
    <section>
      <h2>Agent 群組</h2>
      {msg && <div className="banner error" role="alert">{msg}</div>}
      <table className="card table">
        <thead><tr><th>帳號</th><th>Provider</th><th>狀態</th><th>能力</th><th>目前 attempt</th><th>最後心跳</th><th /></tr></thead>
        <tbody>
          {(agents.data?.items ?? []).map((a) => (
            <tr key={a.id} data-testid="agent-row" data-agent-id={a.id} data-state={a.state} data-attempt-id={a.current_attempt_id ?? ''}>
              <td>{a.unix_user} <code className="muted">{a.id.slice(0, 8)}</code></td><td>{a.provider}</td>
              <td><span className={`pill ag-${a.state}`}>{AGENT_LABEL[a.state] ?? a.state}</span></td>
              <td>{a.capabilities.join(', ')}</td><td><code>{a.current_attempt_id?.slice(0, 8) ?? '—'}</code></td><td>{fmt(a.heartbeat_at)}</td>
              <td>
                {a.state !== 'draining' && <button data-testid="agent-drain" onClick={() => act(() => post(`/agents/${a.id}/commands`, { command: 'drain' }))}>排空</button>}
                {['draining', 'disabled', 'quarantined', 'auth_required'].includes(a.state) &&
                  <button data-testid="agent-enable" onClick={() => act(() => post(`/agents/${a.id}/commands`, { command: 'enable' }))}>啟用</button>}
              </td>
            </tr>
          ))}
          {agents.data && agents.data.items.length === 0 && <tr><td colSpan={7} className="muted">沒有可見的 agent</td></tr>}
        </tbody>
      </table>
      <h3>需要處理</h3>
      <table className="card table">
        <thead><tr><th>嚴重度</th><th>內容</th><th>狀態</th><th>時間</th><th /></tr></thead>
        <tbody>
          {(alerts.data?.items ?? []).map((x) => (
            <tr key={x.id} data-testid="attention-row" data-dedup-key={x.dedup_key} data-state={x.state}>
              <td>{x.severity}</td><td>{x.message}<div className="muted small"><code>{x.dedup_key}</code></div></td>
              <td>{x.state === 'open' ? '未處理' : x.state === 'acked' ? '已確認' : '已解決'}</td><td>{fmt(x.created_at)}</td>
              <td>{x.state === 'open' && <button data-testid="attention-ack" onClick={() => act(() => post(`/attentions/${x.id}/ack`, {}))}>確認</button>}</td>
            </tr>
          ))}
          {alerts.data && alerts.data.items.length === 0 && <tr><td colSpan={5} className="muted">目前沒有待處理事項</td></tr>}
        </tbody>
      </table>
    </section>
  );
}

function RunPage({ runId, go }: { runId: string; go: (p: string) => void }) {
  const { data, error } = usePoll(() => api<TestRun>(`/test-runs/${runId}`), 10000, [runId]);
  if (error && !data) return <Denied error={error} />;
  if (!data) return <p className="muted">載入中…</p>;
  return (
    <section>
      <h2>測試執行 <code>{data.run_id}</code></h2>
      <table className="card table">
        <thead><tr><th>Run</th><th>結果</th><th>Commit</th><th>階段</th><th>案例</th></tr></thead>
        <tbody><RunRow r={data} go={go} /></tbody>
      </table>
      <p className="muted small">候選版本：<code>{data.candidate_sha ?? '—'}</code>・匯入時間：{fmt(data.imported_at)}</p>
    </section>
  );
}

export default function App() {
  const [path, go] = usePath();
  if (path === '/login') return <Login />;
  const task = path.match(/^\/projects\/([0-9a-f-]{36})\/tasks\/([0-9a-f-]{36})\/?$/);
  const run = path.match(/^\/test-runs\/([0-9a-f-]{36})\/?$/);
  let page: ReactNode;
  if (task) page = <TaskPage key={task[2]} taskId={task[2]} go={go} />;
  else if (run) page = <RunPage key={run[1]} runId={run[1]} go={go} />;
  else if (path === '/' || path === '/projects') page = <Projects go={go} />;
  else if (path === '/agents') page = <AgentsPage />;
  else page = <Denied error={new ApiError(404, 'not_found', 'not found')} />;
  return <Shell go={go}>{page}</Shell>;
}
