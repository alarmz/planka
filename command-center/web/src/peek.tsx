// PM-8 Space 預覽 (ADR-0028 §9, PM-CONTRACT §4.1): a read-only panel on the right of the task list / board. tasks.tsx (X1) mounts
// it while a task is chosen and changes `taskId` as J/K move the focus; the panel itself handles Esc and Space (peekCloses in
// hotkeys.ts) and calls `onClose`. It never takes the focus, so the list keys keep working; when it closes while the focus is in it
// (or nowhere), the focus goes back to the task's row or card. No control here changes data: links and 「開啟任務頁」 only.
import { useEffect, useRef } from 'react';
import { api, type Agent, type Attempt, type Question, type Task } from './api';
import { fmt, Link, STATE_LABEL, usePoll } from './common';
import { ErrorRetry } from './controls';
import { readAllProjects } from './duration';
import { peekCloses } from './hotkeys';
import './pm-palette.css';

type PeekTask = Task & { milestone_id?: string | null };
const RECENT_ATTEMPTS = 5;
// same wording as the task page (App.tsx)
const ATTEMPT_LABEL: Record<string, string> = {
  queued: '排隊中', leased: '已指派', running: '執行中', succeeded: '成功', failed: '失敗', canceled: '已取消', recovery_pending: '復原中',
  needs_input: '等待回答',
};
const STAGE_LABEL: Record<string, string> = { dev: '開發', review: '審查', validation: '驗證' };
const WAIT_LABEL: Record<string, string> = {
  capability_unavailable: '沒有具備所需能力且有權限的 agent', pinned_agent_unavailable: '指定的 agent 無法接手',
  project_concurrency_limit: '已達專案同時執行上限', retry_backoff: '重試退避中', no_idle_agent: '沒有閒置的 agent',
};
const blockText = (r: string, title: (id: string) => string) => (r.startsWith('waiting_on:') ? `等待前置任務「${title(r.slice(11))}」完成`
  : r.startsWith('prerequisite_canceled:') ? `前置任務「${title(r.slice(22))}」已取消，需重新規劃` : r);

/** The row or card of this task in the page (never the panel itself). */
const rowOf = (taskId: string) => [...document.querySelectorAll<HTMLElement>('[data-task-id]')].find((el) => el.dataset.taskId === taskId);

export function PeekPanel({ taskId, onClose, go }: { taskId: string; onClose: () => void; go: (p: string) => void }) {
  const ref = useRef<HTMLElement>(null);
  const latest = useRef({ taskId, onClose });
  latest.current = { taskId, onClose };
  // read once per panel, not per task: J/K through a list must not re-read every project
  const projects = usePoll(() => readAllProjects((p) => api<{ items: { id: string; name: string }[]; next_cursor?: string | null }>(p)), 0, []);
  const agents = usePoll(() => api<{ items: Agent[] }>('/agents'), 0, []);

  useEffect(() => {
    // capture: the panel decides before the list's own handlers, so Space on the row closes instead of re-opening
    const onKey = (e: KeyboardEvent) => {
      const panel = ref.current;
      if (!panel || document.querySelector('dialog[open]')) return; // the command menu or another dialog has the keys
      const inPanel = e.target instanceof Node && panel.contains(e.target);
      if (!peekCloses(e, inPanel)) return;
      e.preventDefault();
      e.stopPropagation();
      const active = document.activeElement;
      const lost = !active || active === document.body || panel.contains(active);
      latest.current.onClose();
      if (lost) rowOf(latest.current.taskId)?.focus();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  const close = () => {
    const back = rowOf(taskId);
    onClose();
    back?.focus();
  };
  const projectName = (id: string) => projects.data?.find((p) => p.id === id)?.name;
  const agentName = (id: string) => agents.data?.items.find((a) => a.id === id)?.unix_user;
  return (
    <aside ref={ref} className="peek" data-testid="peek-panel" data-peek-task={taskId} aria-label="任務預覽" tabIndex={-1}>
      <div className="peek-bar">
        <span className="muted small">預覽</span>
        <span className="peek-keys muted small" aria-hidden="true"><kbd>Space</kbd>／<kbd>Esc</kbd> 關閉</span>
        <button type="button" className="peek-x" data-testid="peek-close" aria-label="關閉預覽" title="關閉預覽（Esc）" onClick={close}>✕</button>
      </div>
      <PeekBody key={taskId} taskId={taskId} go={go} projectName={projectName} agentName={agentName} />
    </aside>
  );
}

function PeekBody({ taskId, go, projectName, agentName }: { taskId: string; go: (p: string) => void;
  projectName: (id: string) => string | undefined; agentName: (id: string) => string | undefined }) {
  const task = usePoll(() => api<PeekTask>(`/tasks/${taskId}`), 5000, [taskId]);
  const denied = !!task.error && [403, 404].includes(task.error.status);
  const attempts = usePoll(() => (denied ? Promise.resolve({ items: [] as Attempt[] }) : api<{ items: Attempt[] }>(`/tasks/${taskId}/attempts`)), 5000, [taskId, denied]);
  const questions = usePoll(() => (denied ? Promise.resolve({ items: [] as Question[] }) : api<{ items: Question[] }>(`/tasks/${taskId}/questions`)),
    5000, [taskId, denied, task.data?.open_question_id]);
  const t = task.data;
  const pid = t?.project_id;
  const mid = t?.milestone_id ?? null;
  const milestones = usePoll(() => (pid && mid ? api<{ items: { id: string; name: string }[] }>(`/projects/${pid}/milestones`)
    : Promise.resolve(null)), 0, [pid, mid]);
  const blocked = t?.state === 'BLOCKED' && t.block_reasons.length > 0;
  const siblings = usePoll(() => (pid && blocked ? api<{ items: Task[] }>(`/projects/${pid}/tasks`) : Promise.resolve(null)), 0, [pid, blocked]);

  if (denied) return <div className="peek-body"><p className="banner error" role="alert" data-testid="peek-denied">找不到這個任務，或你沒有此專案的權限。</p></div>;
  if (!t) {
    return task.error ? <div className="peek-body"><ErrorRetry text="無法載入任務。" testid="peek" onRetry={task.reload} /></div> : (
      <div className="peek-body" data-testid="peek-loading" aria-busy="true">
        <span className="sr-only">載入中…</span>
        <div className="peek-skel w60" /><div className="peek-skel w40" /><div className="peek-skel w80" /><div className="peek-skel w70" />
      </div>
    );
  }
  const active = attempts.data?.items.find((a) => a.lease_active && a.agent_id);
  const agent = active?.agent_id ? agentName(active.agent_id) ?? active.agent_id.slice(0, 8)
    : t.pinned_agent ? t.pinned_agent_unix_user ?? agentName(t.pinned_agent) ?? t.pinned_agent.slice(0, 8) : null;
  const titleOf = (id: string) => siblings.data?.items.find((x) => x.id === id)?.title ?? id.slice(0, 8);
  const reason = t.state === 'READY' && t.wait_reason ? WAIT_LABEL[t.wait_reason] ?? t.wait_reason
    : blocked ? t.block_reasons.map((r) => blockText(r, titleOf)).join('；') : null;
  const open = (questions.data?.items ?? []).filter((q) => q.state === 'open');
  const recent = [...(attempts.data?.items ?? [])].sort((a, b) => b.seq - a.seq).slice(0, RECENT_ATTEMPTS);
  const milestone = mid ? milestones.data?.items.find((m) => m.id === mid)?.name ?? '…' : '沒有里程碑';
  return (
    <div className="peek-body">
      <h3 className="peek-title" data-testid="peek-title">{t.title}</h3>
      <dl className="peek-kv">
        <dt>狀態</dt>
        <dd><span className={`pill st-${t.state}`} data-testid="peek-state" data-state={t.state}>{STATE_LABEL[t.state] ?? t.state}</span></dd>
        <dt>專案</dt><dd data-testid="peek-project">{projectName(t.project_id) ?? <span className="muted">…</span>}</dd>
        {'milestone_id' in t && <><dt>里程碑</dt><dd data-testid="peek-milestone" className={mid ? undefined : 'muted'}>{milestone}</dd></>}
        <dt>Agent</dt><dd data-testid="peek-agent" className={agent ? undefined : 'muted'}>{agent ?? '未指定'}</dd>
        {reason && <><dt>{blocked ? '受阻原因' : '等待原因'}</dt><dd data-testid="peek-reason">{reason}</dd></>}
        <dt>更新</dt><dd className="muted">{fmt(t.updated_at)}</dd>
      </dl>

      {open.length > 0 && (
        <section className="peek-section" aria-label="未回答的提問">
          <h4>未回答的提問</h4>
          <ul className="peek-questions">
            {open.map((q) => (
              <li key={q.id} data-testid="peek-question" data-question-id={q.id}>
                <p className="peek-q">{q.prompt}</p>
                <Link to={`/tasks/${t.id}#questions`} go={go} testid="peek-answer">前往回答</Link>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="peek-section" aria-label="最近的執行">
        <h4>最近的執行</h4>
        {!attempts.data ? (attempts.error ? <ErrorRetry text="無法載入執行紀錄。" testid="peek" onRetry={attempts.reload} />
          : <p className="muted small">載入中…</p>)
          : recent.length === 0 ? <p className="muted small">尚未派工</p> : (
            <table className="peek-attempts">
              <thead><tr><th>#</th><th>階段</th><th>Agent</th><th>結果</th></tr></thead>
              <tbody>
                {recent.map((a) => (
                  <tr key={a.id} data-testid="peek-attempt" data-state={a.state}>
                    <td className="muted">{a.seq}</td>
                    <td>{STAGE_LABEL[a.stage_kind] ?? a.stage_kind}</td>
                    <td className="peek-clip">{a.agent_id ? agentName(a.agent_id) ?? a.agent_id.slice(0, 8) : '—'}</td>
                    <td><span className={`pill at-${a.state}`}>{ATTEMPT_LABEL[a.state] ?? a.state}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
      </section>

      <div className="peek-foot">
        <button type="button" data-testid="peek-open" onClick={() => go(`/tasks/${t.id}`)}>開啟任務頁</button>
      </div>
    </div>
  );
}
