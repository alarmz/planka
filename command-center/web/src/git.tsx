// ADR-0018 §4: what the Git broker did for a GitLab-bound task — MR, candidate branch, CI of the exact candidate, outbox
// operations — and the owner's controlled revert after a failed post-merge smoke (G4-010). Read-only for everyone else.
import { useState } from 'react';
import { ApiError, api, post } from './api';
import { fmt, usePoll } from './common';

export type GitOp = { op_key: string; kind: string; state: string; tries: number; last_error: string | null; created_at: string; updated_at: string };
export type TaskGit = {
  binding: string | null; candidate_sha: string | null; target_sha: string | null; candidate_ref: string | null;
  mr_iid: number | null; mr_url: string | null;
  ci: { pipeline_id: number; status: string; source: string; candidate_sha: string; updated_at: string } | null;
  ops: GitOp[];
  merge_result: { repo?: string; merged_sha?: string; smoke?: { status: string }; revert?: { sha: string; main_before: string } } | null;
};

const CI_LABEL: Record<string, string> = {
  created: '已建立', waiting_for_resource: '等待資源', preparing: '準備中', pending: '排隊中', running: '執行中', success: '通過',
  failed: '失敗', canceled: '已取消', skipped: '略過', manual: '等待手動', scheduled: '已排程',
};
const OP_LABEL: Record<string, string> = {
  push_agent: '推送 agent 分支', push_candidate: '推送 candidate 分支', ensure_mr: '建立／確認 MR', note: 'MR 留言', merge: '受控合併', revert: '受控 revert',
};
const OP_STATE: Record<string, string> = { pending: '等待中', done: '完成', failed: '失敗（不重試）' };

export function GitPanel({ taskId, role }: { taskId: string; role: string | null }) {
  const q = usePoll(() => api<TaskGit>(`/tasks/${taskId}/git`), 3000, [taskId]);
  const [msg, setMsg] = useState<string | null>(null);
  const g = q.data;
  if (!g || g.binding !== 'gitlab') return null;
  const smokeFailed = g.merge_result?.repo === 'gitlab' && g.merge_result.smoke?.status === 'fail';
  const reverted = !!g.merge_result?.revert;
  const revert = async () => {
    setMsg(null);
    try {
      await post(`/tasks/${taskId}/git/revert`, {});
      setMsg('已排入受控 revert：broker 會在 main 上新增一個 revert commit（不改寫歷史）。');
      q.reload();
    } catch (e) {
      setMsg(e instanceof ApiError ? `${e.code}：${e.message}` : String(e));
    }
  };
  return (
    <div className="card" data-testid="git-panel">
      <h3>GitLab（sandbox）</h3>
      <div className="kv">
        <div><span className="muted">Merge request</span>
          <span data-testid="git-mr" data-iid={g.mr_iid ?? ''}>
            {g.mr_iid ? (g.mr_url ? <a href={g.mr_url} target="_blank" rel="noreferrer">!{g.mr_iid}</a> : `!${g.mr_iid}`) : '尚未建立'}
          </span></div>
        <div><span className="muted">Candidate 分支</span><code data-testid="git-candidate-ref">{g.candidate_ref ?? '—'}</code></div>
        <div><span className="muted">CI（確切 candidate）</span>
          <span data-testid="git-ci" data-status={g.ci?.status ?? ''} data-candidate-sha={g.ci?.candidate_sha ?? ''}>
            {g.ci ? <><span className={`pill ci-${g.ci.status}`}>{CI_LABEL[g.ci.status] ?? g.ci.status}</span>
              {' '}pipeline #{g.ci.pipeline_id}（{g.ci.source === 'webhook' ? 'webhook' : '輪詢'}，{fmt(g.ci.updated_at)}）</> : '尚無 pipeline'}
          </span></div>
        {g.ci && g.ci.status !== 'success' && <div><span className="muted">合併</span>
          <span data-testid="git-merge-blocked">CI 未通過前不可合併</span></div>}
        {smokeFailed && <div><span className="muted">Release</span>
          <span data-testid="git-release-blocked">合併後 smoke 失敗：release blocked{reverted ? `；已 revert（${g.merge_result!.revert!.sha.slice(0, 12)}）` : ''}</span></div>}
      </div>
      {smokeFailed && !reverted && role === 'owner' &&
        <p><button data-testid="git-revert" onClick={revert}>受控 revert（在 main 新增 revert commit）</button></p>}
      {msg && <p className="muted" data-testid="git-msg">{msg}</p>}
      <table className="table">
        <thead><tr><th>Broker 動作</th><th>狀態</th><th>嘗試</th><th>錯誤</th><th>更新</th></tr></thead>
        <tbody>
          {g.ops.map((o) => (
            <tr key={o.op_key} data-testid="git-op" data-kind={o.kind} data-state={o.state}>
              <td>{OP_LABEL[o.kind] ?? o.kind}</td><td>{OP_STATE[o.state] ?? o.state}</td><td>{o.tries}</td>
              <td className="muted">{o.last_error ?? '—'}</td><td>{fmt(o.updated_at)}</td>
            </tr>
          ))}
          {g.ops.length === 0 && <tr><td colSpan={5} className="muted">尚無 Git 動作</td></tr>}
        </tbody>
      </table>
    </div>
  );
}
