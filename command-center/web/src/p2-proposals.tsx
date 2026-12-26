// Phase 2 wave 2 (W3, ADR-0022): proposals, "請 AI 起草" and the author mark on spec revisions.
// The export names and props are fixed by docs/dev/P2-WEB-CONTRACT.md §3. Everything the screen decides (labels, who may do
// what, what is sent) is a pure function here and is tested in tests/web-unit/p2-proposals.spec.ts.
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError, post, uploadFile, type AttachmentMeta, type Dashboard, type Proposal } from './api';
import { Banner, canWrite, Denied, fmt, Link, usePoll } from './common';
import { Markdown } from './markdown';
import './p2-proposals.css';

// ------------------------------------------------------------------ types (API shapes: contracts/openapi/engine-v1.yaml)
export type ProposalStatus = 'pending' | 'planning' | 'needs_input' | 'awaiting_owner' | 'created' | 'drafted' | 'failed' | 'rejected';
export type PlanQuestion = { kind: 'single' | 'multi' | 'text'; prompt: string; options?: { key: string; label: string }[];
  min_select?: number; max_select?: number; requires_owner?: boolean };
export type PlanAnswer = { question?: PlanQuestion | null; selected?: string[]; text?: string | null };
export type PlanningDocument = { name: string; content_markdown: string; proposal: Proposal };
export type ProjectProposal = { id: string; status: ProposalStatus | string; version: number; idea: string; proposer_id: string | null;
  owner_id: string; origin_agent_id: string | null; author_agent_id: string | null; feedback: string | null;
  document: PlanningDocument | null; question: PlanQuestion | null; answers: PlanAnswer[]; failures: number; reason: string | null;
  project_id: string | null; spec_id: string | null; revision_id: string | null; attachment_ids: string[];
  repo_target_id: string | null; created_at: string | null };
/** The part of GET /me this file needs (declared here: `login.tsx` belongs to another package). */
export type Viewer = { id: string; roles: string[]; owns_projects?: boolean };
export type ActionKey = 'accept' | 'answer' | 'create' | 'return' | 'reject' | 'open_spec';
export type ProposalAction = { key: ActionKey; label: string; href?: string };
type Names = Record<string, string>;
type TargetChoice = { id: string; connection_name: string; project_path: string; check_ok: boolean };
type UserRow = { id: string; username: string; display_name: string | null; disabled: boolean };

// ------------------------------------------------------------------ labels
export const STATUS_LABEL: Record<string, string> = { pending: '待受理', planning: '規劃中', needs_input: '等待回答',
  awaiting_owner: '等待 owner 決定', created: '已建立', drafted: '草稿完成', failed: '失敗', rejected: '已拒絕' };
export const statusLabel = (status: string) => STATUS_LABEL[status] ?? status;
const STATUS_TONE: Record<string, string> = { created: 'ok', drafted: 'ok', failed: 'bad', rejected: 'bad' };

/** W3-7: shown on the proposal page and next to every AI draft. */
export const AI_APPROVAL_NOTE = 'AI 起草的規格和人寫的一樣，要 owner 核准後才會建立任務、派工。';

const REASON_TEXT: Record<string, string> = {
  secret_detected: '內容裡偵測到疑似密碼或金鑰之類的機密資料，已擋下，沒有存檔也沒有再送出。',
  invalid_document: 'agent 交回的文件格式不對（缺少名稱、規格內容或任務清單）。',
  invalid_proposal: 'agent 交回的任務清單格式不對。',
  unknown_key: '任務清單裡有任務的前置或上層指向不存在的任務。',
  cycle: '任務清單的前置關係形成循環（互相等待），無法排出順序。',
  duplicate_key: '任務清單裡有重複的任務代號。',
  self_dependency: '任務清單裡有任務把自己設成前置。',
  capability: '任務清單裡有不支援的任務類型。',
  too_many: '任務清單超過 50 筆上限。',
  empty: '任務清單是空的。',
  provider_failed: '模型服務執行失敗，沒有產出結果。',
  permission_denied: '規劃 agent 嘗試做不被允許的事（規劃只能讀、不能改程式或送出 Git 變更），已擋下。',
  workspace_error: '規劃用的唯讀工作區準備失敗。',
  tree_not_clear: '規劃結束後工作區有不該出現的變更，該 agent 已被隔離，需要管理員處理。',
  draft_refused: '草稿存不進這份規格（提出的人可能已經沒有這個專案的編輯權限）。',
  owner_required: '這個問題需要專案 owner 回答，但專案目前沒有可用的 owner。',
  project_access_denied: '提出的人已經沒有這個專案的權限。',
  attachment_unavailable: '附件已經讀不到（被移除，或提出的人失去權限）。',
  proposer_unavailable: '提出的人帳號已停用。',
  artifact_tampered: '附件內容與紀錄不符，為了安全不予使用。',
  unsupported_type: '附件不是純文字或 Markdown，規劃 agent 不能讀。',
  cancel: '規劃已被取消。',
};
/** Why planning failed, for people. Unknown codes keep the raw code so it can be reported. */
export const reasonText = (reason: string | null | undefined): string => (!reason ? '' : REASON_TEXT[reason] ?? `規劃失敗（${reason}）`);

/** Every error of this file's requests as a sentence a person can act on. */
export function errorText(e: unknown): string {
  const err = e as { status?: number; code?: string };
  if (err.status === 0) return '連不到伺服器，無法確認這個操作有沒有完成。請稍後重新整理確認狀態，必要時再按一次（重送不會重複建立）。';
  switch (err.code) {
    case 'version_conflict': return '資料已被別人更新，畫面已重新讀取。請看過最新狀態後再操作一次。';
    case 'forbidden': return '你沒有做這個操作的權限。';
    case 'not_found': return '找不到這筆資料，或你沒有權限。';
    case 'validation_failed': return '送出的內容不符合要求，請檢查後再試（文字不可空白，最多 20,000 個字）。';
    case 'secret_detected': return '內容或附件裡偵測到疑似密碼、金鑰之類的機密資料，不能送給模型。請移除後再試。';
    case 'consent_required': return '有附件時，要先勾選「同意把附件內容送給模型」才能送出。';
    case 'target_not_checked': return '這個 repo target 還沒通過連線檢查，請先到 Repository 設定做「測試連線」。';
    case 'unsupported_type': return '附件只接受純文字（.txt）或 Markdown（.md）。';
    case 'idempotency_conflict': return '這次送出和上一次的內容不同，系統無法判斷是不是重送。請重新整理後再送一次。';
    case 'board_creation_failed': return 'Planka 看板建立失敗，專案還沒建立。請稍後再按一次「建立專案」（重按不會重複建立）。';
    case 'artifact_tampered': return '附件內容與紀錄不符，為了安全不予使用。請重新上傳。';
    case 'proposal_limit': return '這個 agent 已經有兩個還沒處理完的提案。';
    case 'too_large': return '檔案太大。';
    case 'internal': return '伺服器發生錯誤，請稍後再試。';
    default: return `操作失敗（${err.code ?? err.status ?? '未知錯誤'}）`;
  }
}

export const sourceLabel = (p: Pick<ProjectProposal, 'origin_agent_id'>) => (p.origin_agent_id ? 'agent' : '人');
/** Proposals carry user ids only; names are known to user_admin (GET /users). Everyone else sees 你 or a short id. */
export function personLabel(id: string | null | undefined, me: Viewer | undefined, names: Names): string {
  if (!id) return '—';
  if (me && id === me.id) return '你';
  return names[id] ?? `其他使用者（${id.slice(0, 8)}）`;
}
const SUMMARY_MAX = 80;
const summary = (text: string) => {
  const line = text.trim().replace(/\s+/g, ' ');
  const chars = [...line];
  return chars.length > SUMMARY_MAX ? `${chars.slice(0, SUMMARY_MAX).join('')}…` : line;
};

// ------------------------------------------------------------------ permissions (mirror engine/cc_engine/domain/planning.py)
/** planning.creator: the global role, or owner of any project. */
export const canPropose = (me: Viewer | undefined | null) => !!me && (me.roles.includes('project_creator') || !!me.owns_projects);
/** planning.check_target: only repo_admin may attach an existing repo target. */
export const canPickTarget = (me: Viewer | undefined | null) => !!me && me.roles.includes('repo_admin');
/** planning.draft: operator or owner of the project. */
export const canAskDraft = (role: string | null | undefined) => canWrite(role);
export const REJECTABLE: readonly string[] = ['pending', 'planning', 'awaiting_owner', 'needs_input', 'failed'];

/** 狀態 × 身分 → 可用動作 (planning.decide). `projectRole` is the viewer's role on `p.project_id` (spec drafts only). */
export function proposalActions(p: ProjectProposal, me: Viewer | undefined | null, projectRole?: string | null): ProposalAction[] {
  if (!me) return [];
  const isOwner = me.id === p.owner_id;
  const isProposer = !!p.proposer_id && me.id === p.proposer_id;
  const creator = me.roles.includes('project_creator');
  const out: ProposalAction[] = [];
  if (p.status === 'pending' && (isOwner || creator) && canPropose(me)) out.push({ key: 'accept', label: '受理' });
  if (p.status === 'needs_input' && p.question) {
    const plain = isProposer && !p.question.requires_owner;
    const may = p.project_id ? canWrite(projectRole) && (projectRole === 'owner' || plain) : isOwner || plain;
    if (may) out.push({ key: 'answer', label: '送出回答' });
  }
  if (p.status === 'awaiting_owner' && isOwner) out.push({ key: 'create', label: '建立專案' }, { key: 'return', label: '退回重做' });
  if (REJECTABLE.includes(p.status) && (isOwner || isProposer || creator)) out.push({ key: 'reject', label: '拒絕' });
  if ((p.status === 'created' || p.status === 'drafted') && p.spec_id) {
    out.push({ key: 'open_spec', label: p.status === 'created' ? '前往新專案的規格頁' : '前往規格頁看新草稿', href: `/specs/${p.spec_id}` });
  }
  return out;
}

// ------------------------------------------------------------------ forms
export const TEXT_MAX = 20000;
/** planning.check_text: 1–20000 characters, not blank. */
export function textProblem(text: string, what: string): string | null {
  if (!text.trim()) return `請輸入${what}。`;
  const n = text.length;
  return n > TEXT_MAX ? `${what}最多 ${TEXT_MAX.toLocaleString('en-US')} 個字，目前 ${n.toLocaleString('en-US')} 個字。` : null;
}

export type NewProposalForm = { idea: string; ownerId: string; targetId: string; attachmentIds: string[]; consent: boolean };
/** POST /proposals body. Attachments leave only with the consent box ticked. */
export function submitBody(f: NewProposalForm): Record<string, unknown> {
  const body: Record<string, unknown> = { idea: f.idea.trim() };
  if (f.ownerId) body.owner_id = f.ownerId;
  if (f.targetId) body.repo_target_id = f.targetId;
  if (f.consent && f.attachmentIds.length > 0) { body.attachment_ids = f.attachmentIds; body.send_attachments = true; }
  return body;
}

const bounds = (q: PlanQuestion): [number, number] => {
  const count = q.options?.length ?? 0;
  if (q.kind === 'single') return [1, 1];
  return [q.min_select ?? 1, q.max_select ?? count];
};
const boundsText = (q: PlanQuestion) => { const [lo, hi] = bounds(q); return lo === hi ? `請選 ${lo} 項` : `請選 ${lo} 到 ${hi} 項`; };
/** questions.validate_answer, in words. */
export function answerProblem(q: PlanQuestion, selected: string[], text: string): string | null {
  if (q.kind === 'text') return text.trim() ? (text.length > TEXT_MAX ? '回答太長。' : null) : '請輸入回答。';
  if (q.kind === 'single') return selected.length === 1 ? null : '請選一個選項。';
  const [lo, hi] = bounds(q);
  return selected.length >= lo && selected.length <= hi ? null : `${boundsText(q)}。`;
}
export function answerBody(q: PlanQuestion, selected: string[], text: string, version: number): Record<string, unknown> {
  const body: Record<string, unknown> = { expected_version: version };
  if (q.kind !== 'text') body.selected = selected;
  if (text.trim()) body.text = text.trim();
  return body;
}

export type TaskRow = { key: string; title: string; capability: string; needs: string[]; parent: string | null };
/** The task list of a draft: prerequisites and parent shown by title. */
export function taskRows(proposal: Proposal | null | undefined): TaskRow[] {
  const tasks = Array.isArray(proposal?.tasks) ? proposal.tasks : [];
  const title = new Map(tasks.map((t) => [t.key, t.title]));
  return tasks.map((t) => ({ key: t.key, title: t.title, capability: t.capability,
    needs: (t.depends_on ?? []).map((k) => title.get(k) ?? k), parent: t.parent ? title.get(t.parent) ?? t.parent : null }));
}

/** How often the proposal page re-reads: fast while the agent works, slow while a person is awaited, never once it is over. */
export function pollMs(status: string | undefined): number {
  if (status === 'planning') return 3000;
  return status === 'pending' || status === 'needs_input' || status === 'awaiting_owner' ? 15000 : 0;
}

const retryText = (p: ProjectProposal) => `上一次的結果沒有通過檢查（第 ${p.failures} 次：${reasonText(p.reason)}）agent 正在重做，最多 3 次。`;

export type DraftProgress = { kind: 'working' | 'done' | 'failed' | 'question'; text?: string; to?: string };
/** What the "請 AI 起草" button shows for the request it sent. */
export function draftProgress(p: ProjectProposal): DraftProgress {
  if (p.status === 'drafted' && p.spec_id) return { kind: 'done', to: `/specs/${p.spec_id}` };
  if (p.status === 'failed') return { kind: 'failed', text: `AI 起草失敗：${reasonText(p.reason) || '沒有回報原因。'}` };
  if (p.status === 'rejected') return { kind: 'failed', text: '這次起草已被取消。' };
  if (p.status === 'needs_input') return { kind: 'question', text: 'AI 有問題要先問清楚，請到提案頁回答。', to: `/proposals/${p.id}` };
  return { kind: 'working', text: p.failures > 0 && p.reason ? `AI 正在起草。${retryText(p)}` : 'AI 正在起草，完成後會自動帶你到規格頁。' };
}

/** What the person is about to do, to whom, and what follows. */
export function confirmText(action: 'create' | 'return' | 'reject', p: ProjectProposal): string {
  const idea = `「${summary(p.idea)}」`;
  if (action === 'create') {
    return `確定要建立專案「${p.document?.name ?? ''}」嗎？系統會建立一個新的 Planka 看板與專案，把這份草稿存成規格的草稿版本，`
      + '你會成為專案 owner，提出的人成為 operator。建立後不能在這裡取消；規格仍要你核准後才會建立任務、派工。';
  }
  if (action === 'return') return `退回後，規劃 agent 會依你的意見重新規劃提案${idea}，目前這份草稿會被新的取代。`;
  return `確定要拒絕提案${idea}嗎？進行中的規劃會被取消，這個提案就此結束，不能復原；之後要做得重新提出。`;
}

// ------------------------------------------------------------------ SpecAuthorLabel (W3-6)
let agentNames: Promise<Names> | null = null;
/** Agent id → unix user, read once per page load for the hover text. Failure just leaves the id. */
function loadAgentNames(): Promise<Names> {
  agentNames ??= api<{ items: { id: string; unix_user: string }[] }>('/agents')
    .then((r) => Object.fromEntries((r.items ?? []).map((a) => [a.id, a.unix_user])))
    .catch(() => { agentNames = null; return {}; });
  return agentNames;
}
function useAgentName(id: string | null | undefined): string | null {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    if (id) void loadAgentNames().then((m) => { if (alive) setName(m[id] ?? null); });
    return () => { alive = false; };
  }, [id]);
  return name;
}

/** Next to a revision: who wrote it (person or AI agent). Renders nothing for a person. */
export function SpecAuthorLabel({ authorKind, authorAgentId }: { authorKind?: string | null; authorAgentId?: string | null }) {
  const name = useAgentName(authorKind === 'agent' ? authorAgentId : null);
  if (authorKind !== 'agent') return null;
  const who = authorAgentId ? `由 agent ${name ? `${name}（${authorAgentId}）` : authorAgentId} 起草` : '由 AI agent 起草';
  const title = `${who}。${AI_APPROVAL_NOTE}`;
  return <span className="pill p2-ai-mark" data-testid="spec-author-ai" data-agent-id={authorAgentId ?? ''} title={title} aria-label={title}
    tabIndex={0}>AI 起草</span>;
}

// ------------------------------------------------------------------ AiDraftButton (W3-5)
/** One key per distinct submission, so pressing again after a lost response is not a second request. */
function useSubmissionKey() {
  const ref = useRef<{ sig: string; key: string } | null>(null);
  return (body: unknown) => {
    const sig = JSON.stringify(body);
    if (ref.current?.sig !== sig) ref.current = { sig, key: `web-${crypto.randomUUID()}` };
    return ref.current.key;
  };
}

/** "請 AI 起草": on the project's spec list (no specId) and in the spec studio (specId). Hidden when `role` may not ask. */
export function AiDraftButton({ projectId, specId, role, go }: { projectId: string; specId?: string; role: string | null | undefined;
  go: (p: string) => void }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [sent, setSent] = useState<ProjectProposal | null>(null);
  const keyFor = useSubmissionKey();
  const left = useRef(false);
  const pid = sent?.id;
  const [ms, setMs] = useState(0);
  const live = usePoll<ProjectProposal | null>(() => (pid ? api<ProjectProposal>(`/proposals/${pid}`) : Promise.resolve(null)), ms, [pid, ms]);
  const current = live.data && live.data.id === pid ? live.data : sent; // never the previous request's last answer
  const progress = current ? draftProgress(current) : null;
  const status = current?.status;
  useEffect(() => { setMs(pollMs(status)); }, [status]); // stop re-reading once the request is over
  useEffect(() => {
    if (progress?.kind !== 'done' || !progress.to || left.current) return;
    left.current = true;
    // Already on that spec page: it does not re-read on its own, so load it again to show the new draft revision.
    if (window.location.pathname.replace(/\/$/, '') === progress.to) window.location.assign(progress.to);
    else go(progress.to);
  }, [progress?.kind, progress?.to, go]);
  if (!canAskDraft(role)) return null;
  const verb = specId ? '請 AI 修改' : '請 AI 起草';
  const problem = textProblem(note, '說明');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (problem) { setErr(problem); return; }
    const body = specId ? { note: note.trim(), spec_id: specId } : { note: note.trim() };
    setBusy(true); setErr(null);
    try {
      left.current = false;
      setSent(await post<ProjectProposal>(`/projects/${projectId}/spec-drafts`, body, keyFor(body)));
      setOpen(false); setNote('');
    } catch (ex) { setErr(errorText(ex)); } finally { setBusy(false); }
  };
  const working = progress?.kind === 'working' || progress?.kind === 'done';
  return (
    <div className="p2-ai-draft" data-testid="ai-draft" data-state={progress?.kind ?? (open ? 'open' : 'idle')}>
      {!open && !working && (
        <p className="controls">
          <button type="button" className="secondary" data-testid="ai-draft-open" onClick={() => { setOpen(true); setErr(null); }}>{verb}</button>
          <span className="muted small" data-testid="ai-draft-note">{AI_APPROVAL_NOTE}</span>
        </p>
      )}
      {open && !working && (
        <form className="card pad p2-form" onSubmit={submit} data-testid="ai-draft-form">
          <label>{specId ? '要 AI 怎麼修改這份規格？' : '要 AI 起草什麼？'}
            <textarea data-testid="ai-draft-input" rows={4} value={note} maxLength={TEXT_MAX} autoFocus required
              onChange={(e) => setNote(e.target.value)}
              placeholder={specId ? '例如：補上錯誤處理的需求，並把任務拆細一點' : '例如：為訂單匯出功能寫一份規格，並拆成任務'} />
          </label>
          <p className="muted small">規劃 agent 會唯讀地讀專案的 repo、現有規格與討論串裡人留的意見，產出一個新的草稿版本，不會改動已核准的版本。
            說明文字會送給模型供應商，請不要貼密碼或金鑰。{AI_APPROVAL_NOTE}</p>
          {err && <Banner text={err} />}
          <p className="controls">
            <button type="submit" data-testid="ai-draft-submit" disabled={busy || !note.trim()}>{busy ? '送出中…' : `送出，${verb}`}</button>
            <button type="button" className="secondary" data-testid="ai-draft-cancel" disabled={busy} onClick={() => { setOpen(false); setErr(null); }}>取消</button>
          </p>
        </form>
      )}
      {progress && current && (
        <p className={progress.kind === 'failed' ? 'banner error' : 'banner p2-info'} data-testid="ai-draft-status" data-state={progress.kind}
          role={progress.kind === 'failed' ? 'alert' : 'status'}>
          {progress.kind === 'done' ? 'AI 草稿完成，正在帶你到規格頁…' : progress.text}{' '}
          <Link to={`/proposals/${current.id}`} go={go} testid="ai-draft-proposal-link">{progress.kind === 'question' ? '前往回答' : '查看這次起草的詳細狀態'}</Link>
        </p>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ list (W3-1)
function StatusPill({ status, big }: { status: string; big?: boolean }) {
  return <span className={`pill ${STATUS_TONE[status] ?? ''}${big ? ' big' : ''}`} data-testid="proposal-status" data-state={status}>{statusLabel(status)}</span>;
}

const PAGE_INTRO = '提案是「請 AI 規劃一個新專案」的申請：寫下構想後，規劃 agent 會產出規格草稿與任務清單，'
  + '由指定的 owner 決定要不要建立專案。在既有專案按「請 AI 起草」的進度也會列在這裡。';

export function ProposalList({ items, me, names, go }: { items: ProjectProposal[]; me: Viewer | undefined; names: Names; go: (p: string) => void }) {
  if (items.length === 0) {
    return (
      <div className="card pad" data-testid="proposals-empty">
        <p><strong>目前沒有提案。</strong></p>
        <p className="muted">{PAGE_INTRO}</p>
        <p className="muted">{canPropose(me) ? '按上面的「提出新專案」開始。' : '只有具備「專案建立者」角色的人，或任一專案的 owner，才能提出新專案。'}</p>
      </div>
    );
  }
  return (
    <table className="table card p2-proposals" data-testid="proposals-table">
      <thead><tr><th>構想</th><th>來源</th><th>狀態</th><th>指定 owner</th><th>時間</th></tr></thead>
      <tbody>
        {items.map((p) => (
          <tr key={p.id} data-testid="proposal-row" data-id={p.id} data-state={p.status}>
            <td className="wrap"><Link to={`/proposals/${p.id}`} go={go} testid="proposal-link">{summary(p.idea) || '（沒有內容）'}</Link>
              {p.project_id && p.status !== 'created' && <span className="muted small">　既有專案的規格草稿</span>}</td>
            <td data-testid="proposal-source">{sourceLabel(p)}</td>
            <td><StatusPill status={p.status} /></td>
            <td>{personLabel(p.owner_id, me, names)}</td>
            <td className="muted small">{fmt(p.created_at)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** User names for the owner column and the owner picker: only user_admin may read GET /users. */
function useUserDirectory(me: Viewer | undefined, q = ''): { names: Names; users: UserRow[] } {
  const admin = !!me?.roles.includes('user_admin');
  const list = usePoll(() => (admin ? api<{ items: UserRow[] }>(`/users?q=${encodeURIComponent(q)}`) : Promise.resolve({ items: [] as UserRow[] })),
    0, [admin, q]);
  const users = list.data?.items ?? [];
  return { users, names: Object.fromEntries(users.map((u) => [u.id, u.display_name ? `${u.display_name}（${u.username}）` : u.username])) };
}

const TEXT_ATTACHMENT = ['text/plain', 'text/markdown'];
const ATTACH_MAX = 10;

function NewProposalForm({ me, go, onCancel }: { me: Viewer; go: (p: string) => void; onCancel: () => void }) {
  const [idea, setIdea] = useState('');
  const [ownerId, setOwnerId] = useState('');
  const [ownerQuery, setOwnerQuery] = useState('');
  const [targetId, setTargetId] = useState('');
  const [files, setFiles] = useState<AttachmentMeta[]>([]);
  const [consent, setConsent] = useState(false);
  const [store, setStore] = useState('');
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const keyFor = useSubmissionKey();
  const pickTarget = canPickTarget(me);
  const pickOwner = me.roles.includes('user_admin');
  const { users } = useUserDirectory(me, ownerQuery);
  const targets = usePoll(() => (pickTarget ? api<{ items: TargetChoice[] }>('/repo-targets') : Promise.resolve({ items: [] as TargetChoice[] })), 0, [pickTarget]);
  const dash = usePoll(() => api<Dashboard>('/dashboard'), 0, []);
  const stores = (dash.data?.projects ?? []).filter((p) => canWrite(p.role));
  const storeId = store || stores[0]?.id || '';
  const problem = textProblem(idea, '構想');

  const upload = async (list: FileList | null) => {
    if (!list || !storeId) return;
    setUploading(true); setErr(null);
    for (const f of Array.from(list)) {
      try {
        const a = await uploadFile<AttachmentMeta>(storeId, f);
        if (a.sensitivity === 'secret') setErr(`${f.name}：偵測到疑似機密內容，不能送給模型，沒有加入。`);
        else if (!TEXT_ATTACHMENT.includes(a.content_type)) setErr(`${f.name}：${errorText({ code: 'unsupported_type' })}沒有加入。`);
        else setFiles((x) => (x.length >= ATTACH_MAX || x.some((y) => y.id === a.id) ? x : [...x, a]));
      } catch (ex) { setErr(`${f.name}：${errorText(ex)}`); }
    }
    setUploading(false);
    if (fileRef.current) fileRef.current.value = '';
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (problem) { setErr(problem); return; }
    const body = submitBody({ idea, ownerId, targetId, attachmentIds: files.map((a) => a.id), consent });
    setBusy(true); setErr(null);
    try {
      const p = await post<ProjectProposal>('/proposals', body, keyFor(body));
      go(`/proposals/${p.id}`);
    } catch (ex) { setErr(errorText(ex)); setBusy(false); }
  };

  return (
    <form className="card pad p2-form" onSubmit={submit} data-testid="proposal-form" aria-label="提出新專案">
      <h3>提出新專案</h3>
      <label>構想（必填）
        <textarea data-testid="proposal-idea" rows={6} value={idea} maxLength={TEXT_MAX} required autoFocus onChange={(e) => setIdea(e.target.value)}
          placeholder="想做什麼、給誰用、做到什麼程度算完成。寫得越具體，規劃 agent 問的問題越少。" />
        <span className="muted small" data-testid="proposal-idea-count">{idea.length.toLocaleString('en-US')} / {TEXT_MAX.toLocaleString('en-US')}</span>
      </label>
      <p className="muted small">構想會送給模型供應商，請不要貼密碼、金鑰或其他機密資料。</p>

      <label>指定 owner（選填）
        {pickOwner && <input data-testid="proposal-owner-search" value={ownerQuery} onChange={(e) => setOwnerQuery(e.target.value)} placeholder="輸入帳號或姓名篩選" />}
        <select data-testid="proposal-owner" value={ownerId} onChange={(e) => setOwnerId(e.target.value)}>
          <option value="">我自己</option>
          {users.filter((u) => !u.disabled && u.id !== me.id).map((u) => (
            <option key={u.id} value={u.id}>{u.display_name ? `${u.display_name}（${u.username}）` : u.username}</option>
          ))}
        </select>
        <span className="muted small">owner 是決定要不要建立這個專案的人，建立後也是專案 owner。
          {!pickOwner && '目前只有使用者管理員查得到其他帳號；你提出的提案會由你自己當 owner。'}</span>
      </label>

      {pickTarget && (
        <label>既有 repo target（選填）
          <select data-testid="proposal-target" value={targetId} onChange={(e) => setTargetId(e.target.value)}>
            <option value="">不指定（之後再綁定）</option>
            {(targets.data?.items ?? []).map((t) => (
              <option key={t.id} value={t.id} disabled={!t.check_ok}>{t.connection_name}／{t.project_path}{t.check_ok ? '' : '（尚未通過連線檢查）'}</option>
            ))}
          </select>
          <span className="muted small">{targets.error ? '讀不到 repo target 清單，可以先不指定。' : '建立專案時會把這個 repo 綁到新專案。'}</span>
        </label>
      )}

      <fieldset className="p2-fieldset" data-testid="proposal-attachments">
        <legend>附件（選填）</legend>
        {dash.data && stores.length === 0 && (
          <p className="muted small" data-testid="proposal-attachments-unavailable">附件要存放在一個你有編輯權限的既有專案底下；你目前沒有這樣的專案，所以這次不能附檔。</p>
        )}
        {stores.length > 0 && (
          <>
            <label>附件存放在哪個專案
              <select data-testid="proposal-attachment-project" value={storeId} disabled={files.length > 0} onChange={(e) => setStore(e.target.value)}>
                {stores.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
            <label>選擇檔案（純文字或 Markdown，最多 {ATTACH_MAX} 個）
              <input ref={fileRef} data-testid="proposal-file" type="file" multiple accept=".txt,.md,text/plain,text/markdown"
                disabled={uploading || files.length >= ATTACH_MAX} onChange={(e) => void upload(e.target.files)} />
            </label>
            {uploading && <p className="muted small" role="status">上傳中…</p>}
            {files.length > 0 && (
              <ul className="p2-files" data-testid="proposal-file-list">
                {files.map((a) => (
                  <li key={a.id} data-testid="proposal-file-item">
                    <a href={`/api/v1/attachments/${a.id}/content`} target="_blank" rel="noopener noreferrer" data-testid="proposal-file-preview">{a.filename}</a>
                    <span className="muted small">（點檔名可先預覽內容）</span>
                    <button type="button" className="link" data-testid="proposal-file-remove" aria-label={`移除附件 ${a.filename}`}
                      onClick={() => setFiles((x) => x.filter((y) => y.id !== a.id))}>移除</button>
                  </li>
                ))}
              </ul>
            )}
            <label className="p2-check">
              <input type="checkbox" data-testid="proposal-consent" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
              <span>同意把附件內容送給模型</span>
            </label>
            {files.length > 0 && !consent && (
              <p className="banner p2-warn" data-testid="proposal-consent-note" role="status">還沒勾選同意：送出時不會帶附件，規劃 agent 只會看到構想文字。</p>
            )}
          </>
        )}
      </fieldset>

      {err && <Banner text={err} />}
      <p className="controls">
        <button type="submit" data-testid="proposal-submit" disabled={busy || uploading || !idea.trim()}>{busy ? '送出中…' : '送出提案'}</button>
        <button type="button" className="secondary" data-testid="proposal-form-cancel" disabled={busy} onClick={onCancel}>取消</button>
        <span className="muted small">送出後規劃 agent 就會開始規劃。{AI_APPROVAL_NOTE}</span>
      </p>
    </form>
  );
}

/** `/proposals`: the list plus "提出新專案". */
export function ProposalsPage({ go }: { go: (p: string) => void }) {
  const me = usePoll(() => api<Viewer>('/me'), 0, []);
  const list = usePoll(() => api<{ items: ProjectProposal[] }>('/proposals'), 15000, []);
  const { names } = useUserDirectory(me.data);
  const [open, setOpen] = useState(false);
  if (list.error && !list.data) return <Denied error={list.error} />;
  const may = canPropose(me.data);
  return (
    <section data-testid="proposals-page">
      <h2>提案</h2>
      <p className="muted small" data-testid="proposals-intro">{PAGE_INTRO}{AI_APPROVAL_NOTE}</p>
      {may && !open && (
        <p className="controls"><button type="button" data-testid="proposal-new" onClick={() => setOpen(true)}>提出新專案</button></p>
      )}
      {may && open && me.data && <NewProposalForm me={me.data} go={go} onCancel={() => setOpen(false)} />}
      {!list.data ? <p className="muted" data-testid="proposals-loading" role="status">載入中…</p>
        : <ProposalList items={list.data.items} me={me.data} names={names} go={go} />}
    </section>
  );
}

// ------------------------------------------------------------------ one proposal (W3-3, W3-4)
function QuestionText({ q }: { q: PlanQuestion }) {
  return <p className="p2-question" data-testid="proposal-question">{q.prompt}{q.requires_owner && <span className="pill">需要 owner 回答</span>}</p>;
}

function AnswerForm({ p, busy, onAction }: { p: ProjectProposal; busy: boolean; onAction: Act }) {
  const q = p.question as PlanQuestion;
  const [selected, setSelected] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const toggle = (key: string, on: boolean) => setSelected((s) => (q.kind === 'single' ? [key] : on ? [...s, key] : s.filter((k) => k !== key)));
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const problem = answerProblem(q, selected, text);
    setErr(problem);
    if (!problem) void onAction('answer', answerBody(q, selected, text, p.version));
  };
  return (
    <form className="p2-form" onSubmit={submit} data-testid="proposal-answer-form">
      {q.kind !== 'text' && (
        <fieldset className="p2-fieldset">
          <legend>{q.kind === 'single' ? '請選一個' : boundsText(q)}</legend>
          {(q.options ?? []).map((o) => (
            <label key={o.key} className="p2-check">
              <input type={q.kind === 'single' ? 'radio' : 'checkbox'} name="proposal-answer" value={o.key} data-testid={`proposal-answer-option-${o.key}`}
                checked={selected.includes(o.key)} onChange={(e) => toggle(o.key, e.target.checked)} />
              <span>{o.label}</span>
            </label>
          ))}
        </fieldset>
      )}
      <label>{q.kind === 'text' ? '你的回答' : '補充說明（選填）'}
        <textarea data-testid="proposal-answer-text" rows={3} value={text} maxLength={TEXT_MAX} onChange={(e) => setText(e.target.value)} />
      </label>
      <p className="muted small">回答會送給模型供應商，請不要貼密碼或金鑰。</p>
      {err && <Banner text={err} />}
      <p className="controls"><button type="submit" data-testid="proposal-answer-submit" disabled={busy}>{busy ? '送出中…' : '送出回答'}</button></p>
    </form>
  );
}

type Act = (key: ActionKey, body?: Record<string, unknown>) => Promise<boolean> | boolean | void;
type Panel = 'create' | 'return' | 'reject' | null;

function Decisions({ p, actions, busy, onAction }: { p: ProjectProposal; actions: ProposalAction[]; busy: string | null; onAction: Act }) {
  const [panel, setPanel] = useState<Panel>(null);
  const [feedback, setFeedback] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const has = (k: ActionKey) => actions.some((a) => a.key === k);
  const show = (next: Panel) => { setPanel(next); setErr(null); };
  const run = async (key: 'create' | 'return' | 'reject') => {
    let body: Record<string, unknown> = { expected_version: p.version };
    if (key === 'return') {
      const problem = textProblem(feedback, '退回的意見');
      if (problem) { setErr(problem); return; }
      body = { ...body, feedback: feedback.trim() };
    }
    if (await onAction(key, body)) { setFeedback(''); }
    setPanel(null);
  };
  if (!has('accept') && !has('create') && !has('return') && !has('reject')) return null;
  return (
    <div data-testid="proposal-decisions">
      {panel === null && (
        <p className="controls">
          {has('accept') && <button type="button" data-testid="proposal-accept" disabled={!!busy}
            onClick={() => void onAction('accept', { expected_version: p.version })}>{busy === 'accept' ? '處理中…' : '受理，開始規劃'}</button>}
          {has('create') && <button type="button" data-testid="proposal-create" disabled={!!busy} onClick={() => show('create')}>建立專案</button>}
          {has('return') && <button type="button" className="secondary" data-testid="proposal-return" disabled={!!busy} onClick={() => show('return')}>退回重做</button>}
          {has('reject') && <button type="button" className="danger" data-testid="proposal-reject" disabled={!!busy} onClick={() => show('reject')}>拒絕</button>}
        </p>
      )}
      {panel !== null && (
        <div className="card pad p2-confirm" role="alertdialog" aria-label="確認操作" data-testid="proposal-confirm" data-action={panel}
          onKeyDown={(e) => { if (e.key === 'Escape' && !busy) show(null); }}>
          <p data-testid="proposal-confirm-text">{confirmText(panel, p)}</p>
          {panel === 'return' && (
            <label>給規劃 agent 的意見（必填）
              <textarea data-testid="proposal-feedback" rows={4} value={feedback} maxLength={TEXT_MAX} autoFocus required onChange={(e) => setFeedback(e.target.value)}
                placeholder="哪裡要改、為什麼。意見會送給模型供應商，請不要貼機密資料。" />
            </label>
          )}
          {err && <Banner text={err} />}
          <p className="controls">
            <button type="button" className={panel === 'reject' ? 'danger' : undefined} data-testid="proposal-confirm-yes" autoFocus={panel === 'create'}
              disabled={!!busy || (panel === 'return' && !feedback.trim())} onClick={() => void run(panel)}>
              {busy ? '處理中…' : panel === 'create' ? '確定建立專案' : panel === 'return' ? '確定退回' : '確定拒絕'}</button>
            <button type="button" className="secondary" data-testid="proposal-confirm-no" autoFocus={panel === 'reject'} disabled={!!busy} onClick={() => show(null)}>取消</button>
          </p>
        </div>
      )}
    </div>
  );
}

const STATUS_HELP: Record<string, string> = {
  pending: '這個構想是 agent 在執行任務時提出的，要有人按「受理」，規劃 agent 才會開始規劃。',
  planning: '規劃 agent 正在規劃，這一頁會自動更新，不用重新整理。',
  needs_input: '規劃 agent 有問題要問，回答後才會繼續規劃。',
  awaiting_owner: '規劃完成，等指定的 owner 決定：建立專案、退回重做，或拒絕。',
  created: '專案已建立：Planka 看板、專案與規格草稿都已建好。',
  drafted: 'AI 草稿已存成這份規格的新草稿版本。',
  failed: '規劃失敗，已停止重試。可以拒絕後重新提出。',
  rejected: '這個提案已被拒絕，不會再有任何動作。',
};

/** One proposal as the viewer may see and act on it. No requests here: `onAction` does them. */
export function ProposalView({ p, me, names, projectRole, busy, notice, error, onAction, go }: { p: ProjectProposal; me: Viewer | undefined;
  names: Names; projectRole?: string | null; busy: string | null; notice?: string | null; error?: string | null; onAction: Act;
  go: (p: string) => void }) {
  const actions = proposalActions(p, me, projectRole);
  const can = (k: ActionKey) => actions.some((a) => a.key === k);
  const link = actions.find((a) => a.key === 'open_spec');
  const rows = taskRows(p.document?.proposal);
  const answers = Array.isArray(p.answers) ? p.answers : [];
  const optionLabel = (a: PlanAnswer, key: string) => a.question?.options?.find((o) => o.key === key)?.label ?? key;
  let section: ReactNode = null;
  if (p.status === 'needs_input' && p.question) {
    section = (
      <div className="card pad" data-testid="proposal-question-card">
        <h3>規劃 agent 的問題</h3>
        <QuestionText q={p.question} />
        {can('answer') ? <AnswerForm key={p.version} p={p} busy={busy === 'answer'} onAction={onAction} />
          : <p className="muted small" data-testid="proposal-question-waiting">{p.question.requires_owner ? '這一題要由 owner 回答。' : '等提出的人或指定的 owner 回答。'}</p>}
      </div>
    );
  }
  return (
    <div data-testid="proposal-page" data-state={p.status} data-version={p.version}>
      <p className="controls">
        <StatusPill status={p.status} big />
        <span className="muted small">來源：{sourceLabel(p)}{p.proposer_id && `　提出：${personLabel(p.proposer_id, me, names)}`}
          　指定 owner：{personLabel(p.owner_id, me, names)}　{fmt(p.created_at)}</span>
      </p>
      <p className="muted" data-testid="proposal-status-help">{STATUS_HELP[p.status] ?? ''}</p>
      {p.status === 'planning' && <p className="banner p2-info" data-testid="proposal-working" role="status">規劃中…完成後這裡會出現規格草稿與任務清單。</p>}
      {p.status === 'planning' && p.failures > 0 && p.reason && <p className="banner p2-warn" data-testid="proposal-retry" role="status">{retryText(p)}</p>}
      {p.status === 'failed' && <div className="banner error" data-testid="proposal-reason" role="alert">失敗原因：{reasonText(p.reason) || '沒有回報原因。'}</div>}
      {notice && <p className="banner p2-info" data-testid="proposal-notice" role="status">{notice}</p>}
      {error && <Banner text={error} />}

      <div className="card pad">
        <h3>構想</h3>
        <p className="p2-idea" data-testid="proposal-idea-text">{p.idea}</p>
        {p.attachment_ids.length > 0 && <p className="muted small">附了 {p.attachment_ids.length} 個附件（已同意送給模型）。</p>}
        {p.repo_target_id && <p className="muted small">已指定既有 repo target，建立專案時會一併綁定。</p>}
        {p.project_id && <p className="muted small">這是既有專案的規格草稿請求。{p.spec_id && <Link to={`/specs/${p.spec_id}`} go={go}>開啟規格頁</Link>}</p>}
        {p.feedback && <p className="small" data-testid="proposal-feedback-shown"><strong>owner 退回的意見：</strong>{p.feedback}</p>}
      </div>

      {section}

      {answers.length > 0 && (
        <div className="card pad" data-testid="proposal-answers">
          <h3>已回答的問題</h3>
          <ol className="p2-answers">
            {answers.map((a, i) => (
              <li key={i}><div>{a.question?.prompt ?? '（問題內容已不可得）'}</div>
                <div className="muted">答：{[...(a.selected ?? []).map((k) => optionLabel(a, k)), ...(a.text ? [a.text] : [])].join('；') || '—'}</div></li>
            ))}
          </ol>
        </div>
      )}

      {p.document && (
        <div className="card pad" data-testid="proposal-document">
          <h3>規格草稿：{p.document.name} <SpecAuthorLabel authorKind="agent" authorAgentId={p.author_agent_id} /></h3>
          <div className="p2-draft" data-testid="proposal-draft"><Markdown text={p.document.content_markdown} /></div>
          <h3>任務清單（{rows.length}）</h3>
          <table className="table p2-tasks" data-testid="proposal-tasks">
            <thead><tr><th>#</th><th>標題</th><th>要先完成</th><th>上層任務</th></tr></thead>
            <tbody>
              {rows.map((t, i) => (
                <tr key={t.key} data-testid="proposal-task" data-key={t.key}>
                  <td className="muted">{i + 1}</td><td className="wrap">{t.title}</td>
                  <td className="wrap">{t.needs.length ? t.needs.join('、') : <span className="muted">無</span>}</td>
                  <td className="wrap">{t.parent ?? <span className="muted">—</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="card pad" data-testid="proposal-actions">
        <h3>可以做的事</h3>
        <p className="muted small" data-testid="proposal-approval-note">{AI_APPROVAL_NOTE}</p>
        <Decisions p={p} actions={actions} busy={busy} onAction={onAction} />
        {link?.href && <p><Link to={link.href} go={go} testid="proposal-open-spec">{link.label}</Link></p>}
        {actions.length === 0 && <p className="muted" data-testid="proposal-no-actions">{pollMs(p.status) > 0 ? '目前沒有你可以做的動作。' : '這個提案已經結束。'}</p>}
        {can('answer') && <p className="muted small">請在上面的問題區回答。</p>}
      </div>
    </div>
  );
}

const DONE_TEXT: Partial<Record<ActionKey, string>> = { accept: '已受理，規劃 agent 會開始規劃。', answer: '回答已送出，規劃 agent 會繼續規劃。',
  create: '專案已建立。', return: '已退回，規劃 agent 會依意見重新規劃。', reject: '提案已拒絕。' };

/** `/proposals/:id`: one proposal, its draft and the actions the viewer may take. */
export function ProposalPage({ proposalId, go }: { proposalId: string; go: (p: string) => void }) {
  const me = usePoll(() => api<Viewer>('/me'), 0, []);
  const [ms, setMs] = useState(0);
  const q = usePoll(() => api<ProjectProposal>(`/proposals/${proposalId}`), ms, [proposalId, ms]);
  const status = q.data?.status;
  useEffect(() => { setMs(pollMs(status)); }, [status]);
  const projectId = q.data?.project_id ?? null;
  const roleQ = usePoll(() => (projectId ? api<Dashboard>(`/dashboard?project_id=${projectId}`) : Promise.resolve(null)), 0, [projectId]);
  const projectRole = roleQ.data?.projects.find((x) => x.id === projectId)?.role ?? null;
  const { names } = useUserDirectory(me.data);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const act: Act = async (key, body) => {
    setBusy(key); setNotice(null); setError(null);
    try {
      await api<ProjectProposal>(`/proposals/${proposalId}/${key}`, { method: 'POST', body: JSON.stringify(body ?? {}) });
      setNotice(DONE_TEXT[key] ?? null);
      q.reload();
      return true;
    } catch (ex) {
      setError(errorText(ex));
      if ((ex as ApiError).status === 409 || (ex as ApiError).status === 0) q.reload();
      return false;
    } finally { setBusy(null); }
  };
  return (
    <section>
      <nav className="crumb muted small" data-testid="proposal-crumb"><Link to="/proposals" go={go}>提案</Link><span className="sep">›</span><span>提案內容</span></nav>
      <h2>提案</h2>
      {q.error && !q.data ? <Denied error={q.error} />
        : !q.data ? <p className="muted" data-testid="proposal-loading" role="status">載入中…</p>
          : <ProposalView p={q.data} me={me.data} names={names} projectRole={projectRole} busy={busy} notice={notice} error={error} onAction={act} go={go} />}
    </section>
  );
}
