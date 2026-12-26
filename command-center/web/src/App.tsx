// Command Center web shell (W5/W7, ADR-0010 §7): login, project list, task detail, test-run page.
// data-testid / data-state attributes carry raw enums for tests; visible text is zh-TW.
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { api, ApiError, post, put, type Agent, type Approval, type Attempt, type Attention, type Dashboard, type EligibleAgents, type Project,
  type Question, type Sync, type Task, type TestRun } from './api';
import { AGENT_LABEL, canWrite, Crumb, Denied, fmt, Link, PollWarnings, STATE_LABEL, usePoll } from './common';
import { GitPanel } from './git';
import { GraphPage } from './graph';
import { AttentionTable, Overview } from './overview';
import { SpecsPage, SpecStudio } from './specs';
import { ProjectRepositoryPage, RepoSettingsPage } from './repos';
import { QuestionHistory, QuestionPanel } from './questions';
import { CasePage, RunEvidence, TestCenter } from './tests';
import { GuidancePage } from './guidance';
import { InboxBadge, InboxPage } from './inbox';
import { InsightsPage } from './insights';
import { MilestoneSelect, MilestonesPage } from './milestones';
import { Palette, PaletteButton } from './palette';
import { NAV_EVENT } from './route';
import { Login, LogoutButton, NoAccessHint, PasswordGate, type Me } from './login';
import { AuthSettingsPage } from './p2-auth';
import { ImportPage } from './p2-import';
import { ArchiveButton, IntegrationsPage, ProjectNotionPage } from './p2-notion';
import { canArchiveTask, paletteMounted, shellMode } from './shell';
import { ProposalPage, ProposalsPage } from './p2-proposals';
import { ProjectMembersPage, UsersPage } from './p2-users';
import { TasksPage } from './tasks';
const ATTEMPT_LABEL: Record<Attempt['state'], string> = {
  queued: '排隊中', leased: '已指派', running: '執行中', succeeded: '成功', failed: '失敗', canceled: '已取消', recovery_pending: '復原中',
  needs_input: '等待回答',
};
const WAIT_LABEL: Record<string, string> = {
  capability_unavailable: '沒有具備所需能力且有權限的 agent', pinned_agent_unavailable: '指定的 agent 無法接手',
  project_concurrency_limit: '已達專案同時執行上限', retry_backoff: '重試退避中', no_idle_agent: '沒有閒置的 agent',
};
// ADR-0013 §2: work can be stopped in every execution stage; MERGE_PENDING (not merged yet) too
const CANCELABLE = new Set(['DRAFT', 'WAIT_APPROVAL', 'BLOCKED', 'READY', 'HOLD', 'LEASED', 'RUNNING', 'REVIEW_QUEUED', 'REVIEWING',
  'VALIDATION_QUEUED', 'VALIDATING', 'MERGE_PENDING']);
const ASSIGNABLE = new Set(['DRAFT', 'WAIT_APPROVAL', 'HOLD', 'READY']);
const SYNC_LABEL: Record<Sync['state'], string> = { live: '已同步', stale: '資料可能過期', offline: 'Engine 離線' };


// ------------------------------------------------------------------ routing
function usePath(): [string, (p: string) => void] {
  const [path, setPath] = useState(window.location.pathname);
  useEffect(() => {
    const on = () => setPath(window.location.pathname);
    window.addEventListener('popstate', on);
    window.addEventListener(NAV_EVENT, on);
    return () => { window.removeEventListener('popstate', on); window.removeEventListener(NAV_EVENT, on); };
  }, []);
  // `p` may carry a query string (ADR-0028 §3): the route is the pathname only; pages read the query with useSearch()
  const go = useCallback((p: string) => { window.history.pushState(null, '', p); window.dispatchEvent(new Event(NAV_EVENT)); }, []);
  return [path, go];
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
  const me = usePoll(() => api<Me>('/me'), 0, []);
  const has = (r: string) => !!me.data?.roles.includes(r);
  const nav = (to: string, label: string, testid: string) => (
    <a href={to} data-testid={testid} onClick={(e) => { e.preventDefault(); go(to); }}>{label}</a>
  );
  const mode = shellMode(me);
  // Nothing of the signed-in app is rendered before the Engine said who this is (review P2-RW4 #1).
  // (the command menu sits at the same place as in the full frame below, so one opened this early stays open)
  if (mode === 'loading') return <div className="app" data-testid="shell-loading">{null}<main><p className="muted">載入中…</p></main>{paletteMounted(mode) && <Palette go={go} />}</div>;
  if (mode === 'failed') {
    return (
      <div className="app" data-testid="shell-failed">
        <main>
          <div className="banner error" role="alert" data-testid="error-banner">無法確認你的登入身分（伺服器沒有回應或發生錯誤）。頁面內容在確認之前不會顯示。</div>
          <p><button data-testid="shell-retry" onClick={me.reload}>重試</button></p>
        </main>
      </div>
    );
  }
  // A person who must change their password gets that form alone: no menu, no sync status, no command menu.
  if (mode === 'password') return <div className="app"><main><PasswordGate me={me.data ?? null}>{null}</PasswordGate></main></div>;
  return (
    <div className="app">
      <header className="top">
        <a className="brand" href="/" onClick={(e) => { e.preventDefault(); go('/'); }}>Command Center</a>
        <nav className="nav">
          <a href="/inbox" data-testid="nav-inbox" onClick={(e) => { e.preventDefault(); go('/inbox'); }}>收件匣<InboxBadge /></a>
          <a href="/" onClick={(e) => { e.preventDefault(); go('/'); }}>總覽</a>
          <a href="/projects" onClick={(e) => { e.preventDefault(); go('/projects'); }}>專案</a>
          <a href="/tasks" data-testid="nav-tasks" onClick={(e) => { e.preventDefault(); go('/tasks'); }}>任務</a>
          <a href="/agents" onClick={(e) => { e.preventDefault(); go('/agents'); }}>Agent 群組</a>
          <a href="/insights" data-testid="nav-insights" onClick={(e) => { e.preventDefault(); go('/insights'); }}>Insights</a>
          <a href="/tests" data-testid="nav-tests" onClick={(e) => { e.preventDefault(); go('/tests'); }}>測試中心</a>
          {nav('/proposals', '提案', 'nav-proposals')}
          {has('repo_admin') && nav('/settings/repos', 'Repo 設定', 'nav-repos')}
          {has('repo_admin') && nav('/settings/integrations', '整合', 'nav-integrations')}
          {has('user_admin') && nav('/settings/users', '使用者', 'nav-users')}
          {has('user_admin') && nav('/settings/auth', '登入設定', 'nav-auth')}
        </nav>
        <div className="top-right"><PaletteButton /><SyncStatus /><LogoutButton /></div>
      </header>
      <main>
        <PasswordGate me={me.data ?? null}><PollWarnings>{children}</PollWarnings></PasswordGate>
      </main>
      {paletteMounted(mode) && <Palette go={go} />}
    </div>
  );
}

// ------------------------------------------------------------------ pages
function Projects({ go }: { go: (p: string) => void }) {
  const me = usePoll(() => api<Me>('/me'), 0, []);
  const { data, error } = usePoll(() => api<{ items: Project[] }>('/projects'), 5000, []);
  const [open, setOpen] = useState<string | null>(null);
  const tasks = usePoll(() => (open ? api<{ items: Task[] }>(`/projects/${open}/tasks`) : Promise.resolve({ items: [] as Task[] })), 5000, [open]);
  if (error && !data) return <Denied error={error} />;
  return (
    <section>
      <h2>專案</h2>
      <p className="small" data-testid="project-new-links">
        <Link to="/proposals?new=1" go={go}>提出新專案</Link>・<Link to="/projects/import" go={go}>匯入既有專案</Link>
      </p>
      {!data ? <p className="muted">載入中…</p> : data.items.length === 0 ? (
        <><p className="muted">你目前沒有任何專案的權限。</p><NoAccessHint me={me.data ?? null} /></>
      ) : (
        <ul className="list">
          {data.items.map((p) => (
            <li key={p.id} className="card" data-testid="project-row" data-project-id={p.id}>
              <div className="proj-head">
                <button className="row-btn" aria-expanded={open === p.id} onClick={() => setOpen(open === p.id ? null : p.id)}>
                  <strong>{open === p.id ? '▾' : '▸'} {p.name}</strong>
                  <span className="muted">{Object.entries(p.counts).map(([s, n]) => `${STATE_LABEL[s] ?? s} ${n}`).join('・') || '尚無任務'}</span>
                </button>
                <span className="proj-links small" data-testid="project-links">
                  <Link to={`/projects/${p.id}/graph`} go={go}>依賴圖</Link>・<Link to={`/projects/${p.id}/specs`} go={go}>規格</Link>・
                  <Link to={`/projects/${p.id}/repository`} go={go}>Repository</Link>
                </span>
                <span className="proj-links small" data-testid="project-links-p2">
                  <Link to={`/projects/${p.id}/members`} go={go}>成員</Link>・<Link to={`/projects/${p.id}/notion`} go={go}>Notion</Link>
                </span>
              </div>
              {open === p.id && (
                <ul className="tasks">
                  {(tasks.data?.items ?? []).filter((t) => t.project_id === p.id).map((t) => (
                    <li key={t.id}>
                      <a href={`/projects/${p.id}/tasks/${t.id}`} onClick={(e) => { e.preventDefault(); go(`/projects/${p.id}/tasks/${t.id}`); }}>{t.title}</a>
                      <span>
                        <span className={`pill st-${t.state}`}>{STATE_LABEL[t.state] ?? t.state}</span>
                        {t.open_question_id && <span className="pill at-needs_input" data-testid="task-question-mark">待回答</span>}
                      </span>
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
      <td className="muted wrap" data-testid="run-cases">
        {r.case_ids.map((c, i) => <Fragment key={c}>{i > 0 && ', '}<span className="nobr">{c}</span></Fragment>)}</td>
    </tr>
  );
}

const BLOCK_LABEL = (r: string, title: (id: string) => string) => (r.startsWith('waiting_on:') ? `等待前置任務「${title(r.slice(11))}」完成`
  : r.startsWith('prerequisite_canceled:') ? `前置任務「${title(r.slice(22))}」已取消，需重新規劃` : r);

function TaskPage({ taskId, go }: { taskId: string; go: (p: string) => void }) {
  const task = usePoll(() => api<Task & { milestone_id: string | null }>(`/tasks/${taskId}`), 2000, [taskId]);
  const pid = task.data?.project_id;
  const roleQ = usePoll(() => (pid ? api<Dashboard>(`/dashboard?project_id=${pid}`) : Promise.resolve(null)), 0, [pid]);
  const role = roleQ.data?.projects.find((p) => p.id === pid)?.role ?? null;
  const denied = !!task.error && (task.error.status === 403 || task.error.status === 404);
  const questions = usePoll(() => (denied ? Promise.resolve({ items: [] as Question[] })
    : api<{ items: Question[] }>(`/tasks/${taskId}/questions`)), 2000, [taskId, denied, task.data?.open_question_id]);
  // TaskPage is keyed by taskId. Polls and ref reattachments must not steal the reader's scroll position.
  const revealed = useRef(false);
  const revealQuestion = useCallback((panel: HTMLDivElement | null) => {
    if (panel && !revealed.current && window.location.hash === '#questions') {
      revealed.current = true;
      panel.scrollIntoView({ block: 'center' });
    }
  }, []);
  useEffect(() => {
    if (task.data && questions.data) revealed.current = true;
  }, [task.data, questions.data]);
  useEffect(() => {
    if (window.location.hash !== '#questions') return;
    const cancel = () => { revealed.current = true; };
    const events = ['wheel', 'keydown', 'pointerdown'];
    events.forEach((event) => window.addEventListener(event, cancel, { passive: true }));
    return () => events.forEach((event) => window.removeEventListener(event, cancel));
  }, []);
  const [answerError, setAnswerError] = useState<{ id: string; message: string } | null>(null);
  type AttemptList = { items: (Attempt & { guidance_revision?: number | null })[] };
  const attempts = usePoll(() => (denied ? Promise.resolve<AttemptList>({ items: [] })
    : api<AttemptList>(`/tasks/${taskId}/attempts`)), 2000, [taskId, denied]);
  const runs = usePoll(() => (denied ? Promise.resolve({ items: [] as TestRun[] }) : api<{ items: TestRun[] }>(`/tasks/${taskId}/test-runs`)), 5000, [taskId, denied]);
  const blocked = (task.data?.block_reasons.length ?? 0) > 0;
  const siblings = usePoll(() => (pid && blocked ? api<{ items: Task[] }>(`/projects/${pid}/tasks`) : Promise.resolve({ items: [] as Task[] })), 0, [pid, blocked]);
  const agentList = usePoll(() => (denied ? Promise.resolve({ items: [] as Agent[] }) : api<{ items: Agent[] }>('/agents')), 0, [denied]);
  if (denied) return <Denied error={task.error!} />;
  const t = task.data;
  if (!t) return task.error ? <Denied error={task.error} /> : <p className="muted">載入中…</p>;
  const active = attempts.data?.items.find((a) => a.lease_active);
  const rows = [...(attempts.data?.items ?? [])].sort((a, b) => a.seq - b.seq);
  const titleOf = (id: string) => siblings.data?.items.find((x) => x.id === id)?.title ?? id.slice(0, 8);
  const agentOf = (id: string) => agentList.data?.items.find((x) => x.id === id)?.unix_user;
  const openQuestion = questions.data?.items.find((q) => q.id === t.open_question_id && q.state === 'open');
  const reloadQuestions = () => { task.reload(); questions.reload(); };
  return (
    <section>
      <Crumb projectId={t.project_id} go={go} trail={[{ label: t.title }]} />
      <div className="card head" data-testid="task-head">
        <div>
          <p className="muted small">任務</p>
          <h2>{t.title}</h2>
          <p className="muted small"><code>{t.id}</code></p>
          {canArchiveTask(t.state) && <ArchiveButton projectId={t.project_id} kind="task" docId={t.id} role={role} />}
        </div>
        <div className="kv">
          <div><span className="muted">狀態</span><span className={`pill big st-${t.state}`} data-testid="task-state" data-state={t.state}>{STATE_LABEL[t.state] ?? t.state}</span></div>
          <div><span className="muted">版本</span><span data-testid="task-version">{t.version}</span></div>
          <div><span className="muted">租約</span><span data-testid="lease-state" data-state={active ? 'active' : 'none'}>
            {active ? `有效（epoch ${active.lease_epoch}）` : '無'}</span></div>
          <div><span className="muted">里程碑</span>
            <MilestoneSelect key={t.milestone_id} taskId={taskId} projectId={t.project_id} value={t.milestone_id} canEdit={canWrite(role)} onChange={task.reload} />
          </div>
          <div><span className="muted">Planka 卡片</span><span data-testid="card-state" data-state={t.card_state}>
            {t.card_state === 'deleted' ? '已在 Planka 被刪除（等待 owner 決定：還原卡片或取消任務）' : (t.planka_card_id ?? '投影中…')}</span></div>
          {t.spec_revision_id && <div><span className="muted">規格版本</span><code data-testid="spec-revision" data-revision-id={t.spec_revision_id}>
            {t.spec_revision_id.slice(0, 8)}</code></div>}
          {t.state === 'BLOCKED' && t.block_reasons.length > 0 && <div><span className="muted">受阻原因</span>
            <span data-testid="block-reasons" data-reasons={t.block_reasons.join(',')}>{t.block_reasons.map((r) => BLOCK_LABEL(r, titleOf)).join('；')}</span></div>}
          {t.candidate_sha && t.state !== 'DONE' && <div><span className="muted">候選版本</span>
            <code data-testid="candidate" data-candidate-sha={t.candidate_sha} data-target-sha={t.target_sha ?? ''}>
              {t.candidate_sha.slice(0, 12)}（目標 main {t.target_sha?.slice(0, 12)}）</code></div>}
          {t.merge_result && <div><span className="muted">合併結果</span><span data-testid="merge-result" data-repo={t.merge_result.repo}
            data-merged-sha={t.merge_result.merged_sha ?? ''} data-smoke={t.merge_result.smoke?.status ?? ''}>
            {t.merge_result.merged
              ? `已合併進 main：${t.merge_result.merged_sha?.slice(0, 12)}；合併後 smoke ${t.merge_result.smoke?.status === 'pass' ? '通過' : '失敗（release blocked）'}`
              : '未合併'}</span></div>}
          <div><span className="muted">開發派工</span><span data-testid="assigned-agent">{t.pinned_agent
            ? `指定：${t.pinned_agent_unix_user ?? agentOf(t.pinned_agent) ?? t.pinned_agent.slice(0, 8)}` : '自動派工'}</span></div>
          {t.state === 'READY' && t.wait_reason && <div><span className="muted">等待原因</span>
            <span data-testid="wait-reason" data-reason={t.wait_reason}>{WAIT_LABEL[t.wait_reason] ?? t.wait_reason}</span></div>}
          {t.state === 'READY' && t.not_before && <div><span className="muted">下次可重試</span>
            <span data-testid="retry-at" data-at={t.not_before}>{fmt(t.not_before)}</span></div>}
        </div>
      </div>
      {openQuestion ? <div ref={revealQuestion}><QuestionPanel key={openQuestion.id} question={openQuestion} reload={reloadQuestions}
        error={answerError?.id === openQuestion.id ? answerError.message : undefined}
        setError={(message) => setAnswerError(message ? { id: openQuestion.id, message } : null)} /></div>
        : answerError && <div className="banner error" data-testid="question-error" role="alert">{answerError.message}</div>}
      {t.open_question_id && !openQuestion && questions.error && <Denied error={questions.error} />}
      {canWrite(role) && <TaskControls t={t} role={role} reload={task.reload} />}
      <GitPanel taskId={taskId} role={role} />
      <h3>執行紀錄</h3>
      <table className="card table attempts-table">
        <thead><tr><th>#</th><th>階段</th><th>狀態</th><th>Agent</th><th>Epoch</th><th>結束碼</th><th>失敗分類</th><th>開始</th><th>結束</th></tr></thead>
        <tbody>
          {rows.map((a) => (
            <tr key={a.id} data-testid="attempt-row" data-state={a.state} data-failure-class={a.failure_class ?? ''}>
              <td>{a.seq}</td><td>{a.stage_kind}
                {a.guidance_revision != null && <div className="muted small" data-testid="attempt-guidance">指引 第 {a.guidance_revision} 版</div>}
              </td>
              <td><span className={`pill at-${a.state}`}>{ATTEMPT_LABEL[a.state] ?? a.state}</span></td>
              <td>{a.agent_id ? <>{agentOf(a.agent_id) ?? ''} <code className="muted">{a.agent_id.slice(0, 8)}</code></> : '—'}</td><td>{a.lease_epoch ?? '—'}</td>
              <td>{a.exit_code ?? '—'}</td><td>{a.failure_class ?? '—'}</td><td>{fmt(a.started_at)}</td><td>{fmt(a.finished_at)}</td>
            </tr>
          ))}
          {attempts.data && attempts.data.items.length === 0 && <tr><td colSpan={9} className="muted">尚未派工</td></tr>}
        </tbody>
      </table>
      {questions.data && <QuestionHistory items={questions.data.items} />}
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

const REPLANNABLE = new Set(['DRAFT', 'WAIT_APPROVAL', 'HOLD', 'BLOCKED', 'READY']);

function AssignmentControls({ t, reload }: { t: Task; reload: () => void }) {
  const editable = ASSIGNABLE.has(t.state);
  const eligible = usePoll(() => editable ? api<EligibleAgents>(`/tasks/${t.id}/eligible-agents`)
    : Promise.resolve(null), 5000, [t.id, editable, t.pinned_agent]);
  const [draft, setDraft] = useState<string>();
  const [pending, setPending] = useState(false);
  const [savedVersion, setSavedVersion] = useState(0);
  const [message, setMessage] = useState('');
  const pinned = t.pinned_agent ?? '';
  const items = eligible.data?.items ?? [];
  const choices = new Set(items.map((agent) => agent.id));
  const pick = draft !== undefined && (draft === '' || choices.has(draft)) ? draft : pinned;
  const disabled = !editable || !eligible.data || !!eligible.error || pending || t.version < savedVersion;

  const assign = async () => {
    if (disabled || pick === pinned) return;
    setPending(true);
    setMessage('');
    try {
      const result = await post<{ version: number }>(`/tasks/${t.id}/commands`, {
        command: 'assign', agent_id: pick || null, expected_version: t.version,
      });
      setSavedVersion(result.version);
      setDraft(undefined);
      setMessage(pick ? '已指定開發 agent。' : '已改為自動派工。');
    } catch (e) {
      if (e instanceof ApiError && e.status === 422) {
        const reasons = Array.isArray(e.details?.reasons) ? e.details.reasons.filter((reason) => typeof reason === 'string') : [];
        setMessage(`無法指定此 agent。${reasons.join('；')}`);
      } else if (e instanceof ApiError && e.status === 409) {
        setMessage('任務已派工或版本已更新，請確認目前狀態。');
      } else if (e instanceof ApiError && e.status === 403) {
        setMessage('你沒有指定此任務 agent 的權限。');
      } else {
        setMessage('派工設定更新失敗，請再試一次。');
      }
      eligible.reload();
    } finally {
      setPending(false);
      reload();
    }
  };

  const options = <>
    <option value="">自動派工</option>
    {pinned && !choices.has(pinned) && <option value={pinned} disabled>{t.pinned_agent_unix_user ?? pinned.slice(0, 8)}（目前指定）</option>}
    {items.map((agent) => <option key={agent.id} value={agent.id}>
      {agent.unix_user}（{agent.id.slice(0, 8)}・{agent.busy ? '工作中' : AGENT_LABEL[agent.state] ?? '狀態未知'}）
    </option>)}
  </>;

  return (
    <div className="assignment">
      <div className="assignment-inputs">
        <div className="assignment-label">
          <label htmlFor="task-assignment">指定開發 agent</label>
          <span className="assignment-selects">
            {/* Frozen E2E addresses the native legacy select. Both selects share the same draft. */}
            <select className="assignment-legacy" data-testid="task-assign-select" tabIndex={-1} aria-hidden="true"
              value={pick} disabled={disabled} onChange={(e) => setDraft(e.target.value)}>{options}</select>
            <select id="task-assignment" data-testid="assign-select" value={pick} disabled={disabled} onChange={(e) => setDraft(e.target.value)}>{options}</select>
          </span>
        </div>
        <button type="button" className="secondary" data-testid="assign-apply" disabled={disabled || pick === pinned} onClick={assign}>
          <span data-testid="task-assign">套用派工</span>
        </button>
      </div>
      <p className="muted small">{editable ? '此設定只用於開發階段。' : '目前狀態僅供檢視。草稿、待核准、暫停或可派工時可以調整指定。'}</p>
      {editable && eligible.error && <p className="small" role="alert">無法載入可指定的 agent。</p>}
      {message && <p className="small" role="status">{message}</p>}
    </div>
  );
}

function TaskControls({ t, role, reload }: { t: Task; role: string | null; reload: () => void }) {
  const [msg, setMsg] = useState<string | null>(null);
  const [deps, setDeps] = useState('');
  const run = async (body: Record<string, unknown>) => {
    setMsg(null);
    try {
      const cur = await api<Task>(`/tasks/${t.id}`);
      const r = await post<{ status: string; state: string }>(`/tasks/${t.id}/commands`, { ...body, expected_version: cur.version });
      setMsg(r.status === 'requested' ? '已送出取消要求，等待 runner 確認停止。' : '已完成。');
    } catch (e) {
      setMsg(`操作失敗：${(e as ApiError).message}`);
    }
    reload();
  };
  const approveMerge = async () => {
    setMsg(null);
    try {
      const a = await api<Approval>(`/approvals/${t.merge_approval_id}`);
      await post(`/approvals/${a.id}/decision`, { decision: 'approve', digest: a.digest, expected_version: a.version });
      const now = await api<Task>(`/tasks/${t.id}`);   // ADR-0018: a GitLab merge is queued for the broker (HTTP 202)
      setMsg(now.state === 'MERGE_PENDING' ? '已核准，Git broker 正在合併並回查（完成後才會 DONE）。' : '已核准合併。');
    } catch (e) {
      const err = e as ApiError;
      setMsg(err.code === 'ci_not_passed' ? '操作失敗：此 candidate 的 CI pipeline 尚未通過，不可合併。' : `操作失敗：${err.message}`);
    }
    reload();
  };
  const saveDeps = async () => {
    setMsg(null);
    try {
      const cur = await api<Task>(`/tasks/${t.id}`);
      await put(`/tasks/${t.id}/dependencies`, { prerequisite_ids: deps.split(/[\s,]+/).filter(Boolean), expected_version: cur.version });
      setMsg('已更新前置任務。');
    } catch (e) { setMsg(`操作失敗：${(e as ApiError).message}`); }
    reload();
  };
  return (
    <div className="card controls pad task-controls" data-testid="task-controls">
      <span className="muted small">操作</span>
      <AssignmentControls t={t} reload={reload} />
      {REPLANNABLE.has(t.state) && (
        <span>
          <input data-testid="dep-editor" value={deps} onChange={(e) => setDeps(e.target.value)} placeholder="前置任務 ID（以逗號分隔）" />
          <button data-testid="dep-save" onClick={saveDeps}>設定前置</button>
        </span>
      )}
      {t.spec_revision_id && REPLANNABLE.has(t.state) && <button data-testid="task-replan" onClick={() => run({ command: 'replan' })}>改用最新核准規格</button>}
      {t.state === 'MERGE_PENDING' && role === 'owner' && t.merge_approval_id &&
        <button data-testid="merge-approve" onClick={approveMerge}>核准合併</button>}
      {t.card_state === 'deleted' && role === 'owner' &&
        <button data-testid="card-restore" onClick={() => run({ command: 'restore_card' })}>還原 Planka 卡片</button>}
      {CANCELABLE.has(t.state) && <button className="danger" data-testid="task-cancel" onClick={() => run({ command: 'cancel' })}>取消任務</button>}
      {msg && <span className="muted small" role="status">{msg}</span>}
    </div>
  );
}

function AgentsPage({ go }: { go: (p: string) => void }) {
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
                {a.state !== 'draining' && <button className="secondary" data-testid="agent-drain" onClick={() => act(() => post(`/agents/${a.id}/commands`, { command: 'drain' }))}>排空</button>}
                {['draining', 'disabled', 'quarantined', 'auth_required'].includes(a.state) &&
                  <button data-testid="agent-enable" onClick={() => act(() => post(`/agents/${a.id}/commands`, { command: 'enable' }))}>啟用</button>}
              </td>
            </tr>
          ))}
          {agents.data && agents.data.items.length === 0 && <tr><td colSpan={7} className="muted">沒有可見的 agent</td></tr>}
        </tbody>
      </table>
      <h3>需要處理</h3>
      <AttentionTable items={alerts.data?.items ?? []} go={go} act={act} />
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
      <table className="card table" data-testid="run-table">
        <thead><tr><th>Run</th><th>結果</th><th>Commit</th><th>階段</th><th>案例</th></tr></thead>
        <tbody><RunRow r={data} go={go} /></tbody>
      </table>
      <p className="muted small">候選版本：<code>{data.candidate_sha ?? '—'}</code>・匯入時間：{fmt(data.imported_at)}</p>
      <RunEvidence runId={data.run_id} />
    </section>
  );
}

export default function App() {
  const [path, go] = usePath();
  if (path === '/login') return <Login />;
  const task = path.match(/^\/projects\/([0-9a-f-]{36})\/tasks\/([0-9a-f-]{36})\/?$/) ?? path.match(/^\/tasks\/()([0-9a-f-]{36})\/?$/);
  const run = path.match(/^\/test-runs\/([0-9a-f-]{36})\/?$/);
  const graph = path.match(/^\/projects\/([0-9a-f-]{36})\/graph\/?$/);
  const specList = path.match(/^\/projects\/([0-9a-f-]{36})\/specs\/?$/);
  const spec = path.match(/^\/specs\/([0-9a-f-]{36})\/?$/);
  const tcase = path.match(/^\/tests\/cases\/([A-Z][0-9]-[0-9]{3})\/?$/);
  const repo = path.match(/^\/projects\/([0-9a-f-]{36})\/repository\/?$/);
  const milestones = path.match(/^\/projects\/([0-9a-f-]{36})\/milestones\/?$/);
  const guidance = path.match(/^\/projects\/([0-9a-f-]{36})\/guidance\/?$/);
  const members = path.match(/^\/projects\/([0-9a-f-]{36})\/members\/?$/);
  const notion = path.match(/^\/projects\/([0-9a-f-]{36})\/notion\/?$/);
  const proposal = path.match(/^\/proposals\/([0-9a-f-]{36})\/?$/);
  const imported = path.match(/^\/projects\/import(?:\/([0-9a-f-]{36}))?\/?$/);
  let page: ReactNode;
  if (task) page = <TaskPage key={task[2]} taskId={task[2]} go={go} />;
  else if (run) page = <RunPage key={run[1]} runId={run[1]} go={go} />;
  else if (graph) page = <GraphPage key={graph[1]} projectId={graph[1]} go={go} />;
  else if (specList) page = <SpecsPage key={specList[1]} projectId={specList[1]} go={go} />;
  else if (spec) page = <SpecStudio key={spec[1]} specId={spec[1]} go={go} />;
  else if (repo) page = <ProjectRepositoryPage key={repo[1]} projectId={repo[1]} go={go} />;
  else if (milestones) page = <MilestonesPage key={milestones[1]} projectId={milestones[1]} go={go} />;
  else if (guidance) page = <GuidancePage key={guidance[1]} projectId={guidance[1]} go={go} />;
  else if (members) page = <ProjectMembersPage key={members[1]} projectId={members[1]} go={go} />;
  else if (notion) page = <ProjectNotionPage key={notion[1]} projectId={notion[1]} go={go} />;
  else if (proposal) page = <ProposalPage key={proposal[1]} proposalId={proposal[1]} go={go} />;
  else if (imported) page = <ImportPage key={imported[1] ?? 'new'} importId={imported[1] ?? null} go={go} />;
  else if (path === '/proposals') page = <ProposalsPage go={go} />;
  else if (path === '/settings/users') page = <UsersPage go={go} />;
  else if (path === '/settings/auth') page = <AuthSettingsPage go={go} />;
  else if (path === '/settings/integrations') page = <IntegrationsPage go={go} />;
  else if (path === '/tasks') page = <TasksPage go={go} />;
  else if (path === '/inbox') page = <InboxPage go={go} />;
  else if (path === '/insights') page = <InsightsPage go={go} />;
  else if (path === '/settings/repos') page = <RepoSettingsPage />;
  else if (path === '/') page = <Overview go={go} />;
  else if (path === '/projects') page = <Projects go={go} />;
  else if (path === '/agents') page = <AgentsPage go={go} />;
  else if (path === '/tests') page = <TestCenter go={go} />;
  else if (tcase) page = <CasePage key={tcase[1]} caseId={tcase[1]} go={go} />;
  else page = <Denied error={new ApiError(404, 'not_found', 'not found')} />;
  return <Shell go={go}>{page}</Shell>;
}
