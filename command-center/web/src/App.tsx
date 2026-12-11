// Command Center web shell (W5/W7, ADR-0010 §7): login, project list, task detail, test-run page.
// data-testid / data-state attributes carry raw enums for tests; visible text is zh-TW.
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError, type Attempt, type Project, type Sync, type Task, type TestRun } from './api';

const STATE_LABEL: Record<string, string> = {
  DRAFT: '草稿', WAIT_APPROVAL: '待核准', BLOCKED: '受阻', READY: '可派工', LEASED: '已指派', RUNNING: '執行中',
  REVIEW_QUEUED: '等待審查', REVIEWING: '審查中', VALIDATION_QUEUED: '等待驗證', VALIDATING: '驗證中', MERGE_PENDING: '等待合併',
  DONE: '完成', HOLD: '暫停', CANCEL_REQUESTED: '取消中', CANCELED: '已取消', RECOVERY_PENDING: '復原中', NEEDS_ATTENTION: '需處理',
  FAILED: '失敗',
};
const ATTEMPT_LABEL: Record<string, string> = {
  queued: '排隊中', leased: '已指派', running: '執行中', succeeded: '成功', failed: '失敗', canceled: '已取消', recovery_pending: '復原中',
};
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
  return (
    <section>
      {task.error?.status === 0 && <Denied error={task.error} />}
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
        </div>
      </div>
      <h3>執行紀錄</h3>
      <table className="card table">
        <thead><tr><th>#</th><th>階段</th><th>狀態</th><th>Agent</th><th>Epoch</th><th>結束碼</th><th>失敗分類</th><th>開始</th><th>結束</th></tr></thead>
        <tbody>
          {(attempts.data?.items ?? []).map((a) => (
            <tr key={a.id} data-testid="attempt-row" data-state={a.state}>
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
  else page = <Denied error={new ApiError(404, 'not_found', 'not found')} />;
  return <Shell go={go}>{page}</Shell>;
}
