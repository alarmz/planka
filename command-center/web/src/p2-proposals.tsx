// Phase 2 wave 2 (W3, ADR-0022): proposals, "請 AI 起草" and the author mark on spec revisions.
// The export names and props are fixed by docs/dev/P2-WEB-CONTRACT.md §3. Everything the screen decides (labels, who may do
// what, what is sent) is a pure function here and is tested in tests/web-unit/p2-proposals.spec.ts.
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError, post, uploadFile, type AttachmentMeta, type Dashboard, type Proposal, type SpecRevision } from './api';
import { Banner, canWrite, Denied, fmt, Link, usePoll } from './common';
import { Markdown } from './markdown';
import { useSearch } from './route';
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
  deadline_exceeded: '規劃超過時間上限，已被系統停止。可以拒絕這個提案後重新提出，把構想寫得更具體、範圍小一點。',
  no_progress: '規劃 agent 太久沒有進度，已被系統停止。可以拒絕這個提案後重新提出；一再發生請找管理員看 agent 的狀態。',
};
/** Why planning failed, for people. Unknown codes keep the raw code so it can be reported. */
export const reasonText = (reason: string | null | undefined): string => (!reason ? '' : REASON_TEXT[reason] ?? `規劃失敗（${reason}）`);

/** questions._text_errors: an answer's text (a text answer, or the note of an option answer) is at most 2,000 characters. */
export const ANSWER_MAX = 2000;

/** The outcome is not known (no answer, or the server broke half-way): only then is "the same submission again" a retry. */
export const resultUnknown = (e: unknown): boolean => {
  const status = (e as { status?: number }).status;
  return status === 0 || (typeof status === 'number' && status >= 500);
};
/** The server found something that looks like a secret: what was typed must not stay on screen or in memory. */
export const mustForget = (e: unknown): boolean => (e as { code?: string }).code === 'secret_detected';

/** Every error of this file's requests as a sentence a person can act on. `what` names the request where one code means two things. */
export function errorText(e: unknown, what?: 'answer'): string {
  const err = e as { status?: number; code?: string; details?: Record<string, unknown> };
  if (err.status === 0) {
    return '連不到伺服器，無法確認這個操作有沒有完成。請先到提案清單（或重新讀取這一頁）核對有沒有送出成功，確定沒有才再送一次。'
      + '留在這一頁直接再按一次不會重複建立；但重新整理頁面之後再送，可能會多建立一筆。';
  }
  switch (err.code) {
    case 'version_conflict': return '資料已被別人更新，正在重新讀取。請看過最新狀態後再操作一次。';
    case 'forbidden': return '你沒有做這個操作的權限。';
    case 'not_found': return '找不到這筆資料，或你沒有權限。';
    case 'validation_failed':
      if (err.details?.field === 'owner_username') return '找不到這個帳號，或帳號已停用。請確認帳號名稱完全相同後再試。';
      if (what === 'answer') {
        return `回答沒有被接受：文字最多 ${ANSWER_MAX.toLocaleString('en-US')} 個字，不能含有密碼、金鑰之類的機密資料，選項題要照題目要求的數量選。請修改後再送一次。`;
      }
      return '送出的內容不符合要求，請檢查後再試（文字不可空白，最多 20,000 個字）。';
    case 'secret_detected': return '內容或附件裡偵測到疑似密碼、金鑰之類的機密資料，不能送給模型。請移除後再試。';
    case 'consent_required': return '有附件時，要先勾選「同意把附件內容送給模型」才能送出。';
    case 'target_not_checked': return '這個 repo target 還沒通過連線檢查，請先到 Repository 設定做「測試連線」。';
    case 'unsupported_type': return '附件只接受純文字（.txt）或 Markdown（.md）。';
    case 'type_mismatch': return '檔案內容不是 UTF-8 編碼的純文字（或內容與檔案類型不符），不能當附件。請另存成 UTF-8 的 .txt 或 .md 後再上傳。';
    case 'idempotency_conflict': return '這次送出和上一次的內容不同，系統無法判斷是不是重送。請重新整理後再送一次。';
    case 'board_creation_failed': return 'Planka 看板建立失敗，專案還沒建立。請稍後再按一次「建立專案」（重按不會重複建立）。';
    case 'artifact_tampered': return '附件內容與紀錄不符，為了安全不予使用。請重新上傳。';
    case 'proposal_limit': return '這個 agent 已經有兩個還沒處理完的提案。';
    case 'too_large': return '檔案超過 5 MiB 上限。';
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
/** An "請 AI 起草" request on an existing project. A new-project proposal only gets its project_id when it is `created`. */
export const isSpecDraftRequest = (p: Pick<ProjectProposal, 'project_id' | 'status'>) => !!p.project_id && p.status !== 'created';

/** 狀態 × 身分 → 可用動作 (planning.decide). `projectRole` is the viewer's role on `p.project_id` (null: not a member). */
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
  // The spec page checks the project grant, so the link is only for members (a global creator need not be one).
  if ((p.status === 'created' || p.status === 'drafted') && p.spec_id && projectRole) {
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

export type NewProposalForm = { idea: string; ownerId: string; ownerUsername?: string; targetId: string; attachmentIds: string[];
  consent: boolean };
/** POST /proposals body. `owner_id` and `owner_username` never travel together. Attachments leave only with the consent box ticked. */
export function submitBody(f: NewProposalForm): Record<string, unknown> {
  const body: Record<string, unknown> = { idea: f.idea.trim() };
  if (f.ownerId) body.owner_id = f.ownerId;
  else if (f.ownerUsername?.trim()) body.owner_username = f.ownerUsername.trim();
  if (f.targetId) body.repo_target_id = f.targetId;
  if (f.consent && f.attachmentIds.length > 0) { body.attachment_ids = f.attachmentIds; body.send_attachments = true; }
  return body;
}

// ---- who decides (the designated owner)
/** `user`: picked from the directory (user_admin only). `username`: typed exactly, by someone who may not read the directory. */
export type OwnerChoice = { mode: 'self' } | { mode: 'user'; id: string; label: string } | { mode: 'username'; username: string };
export type OwnerOption = { id: string; label: string };
const userLabel = (u: UserRow) => (u.display_name ? `${u.display_name}（${u.username}）` : u.username);
/** The select's options. The person already picked stays listed whatever the search returns: what is shown is what is sent. */
export function ownerOptions(users: UserRow[], meId: string, picked: OwnerOption | null): OwnerOption[] {
  const rest = users.filter((u) => !u.disabled && u.id !== meId && u.id !== picked?.id).map((u) => ({ id: u.id, label: userLabel(u) }));
  return picked ? [picked, ...rest] : rest;
}
const OTHER_OWNER = '對方看得到構想與附件，由對方決定要不要建立專案，建立後對方是專案 owner。';
/** Shown before the submit button: who this proposal goes to. */
export function ownerSummary(c: OwnerChoice): string {
  if (c.mode === 'user') return `這個提案會交給「${c.label}」：${OTHER_OWNER}`;
  if (c.mode === 'username') return c.username.trim() ? `這個提案會交給帳號「${c.username.trim()}」：${OTHER_OWNER}` : '還沒輸入對方的帳號名稱。';
  return '這個提案會由你自己決定要不要建立專案，建立後你是專案 owner。';
}
export const ownerProblem = (c: OwnerChoice): string | null =>
  (c.mode === 'username' && !c.username.trim() ? '請輸入對方的帳號名稱，或改選「我自己」。' : null);

// ---- attachments
const TEXT_ATTACHMENT = ['text/plain', 'text/markdown'];
export const ATTACH_MAX = 10;
/** engine/cc_engine/domain/attachments.py MAX_BYTES */
export const ATTACH_MAX_BYTES = 5 * 1024 * 1024;
export const ATTACH_NOTICE = '檔案一選就會上傳，存進上面選的專案的附件裡：該專案的所有成員（包含 viewer）都讀得到，請先確認專案選對了。'
  + '之後按「不引用」、取消這張表單，或檔案被判定不能使用，都只是不引用：檔案仍留在該專案的附件裡，這裡沒辦法刪除。點檔名可以下載檢閱內容。';
const TEXT_NAME = /\.(txt|md|markdown)$/i;
const isTextFile = (f: { name: string; type: string }) => TEXT_ATTACHMENT.includes(f.type) || (!f.type && TEXT_NAME.test(f.name));
/** Which of the chosen files are uploaded at all: nothing that cannot be used is stored. `have` = attachments already on the form. */
export function planUploads(files: { name: string; size: number; type: string }[], have: number): { take: number[]; refused: string[] } {
  const take: number[] = [];
  const refused: string[] = [];
  files.forEach((f, i) => {
    if (!isTextFile(f)) refused.push(`${f.name}：只接受純文字（.txt）或 Markdown（.md），這個檔案沒有上傳。`);
    else if (f.size > ATTACH_MAX_BYTES) refused.push(`${f.name}：超過 5 MiB 上限，這個檔案沒有上傳。`);
    else if (have + take.length >= ATTACH_MAX) refused.push(`${f.name}：最多 ${ATTACH_MAX} 個附件，這個檔案沒有上傳。`);
    else take.push(i);
  });
  return { take, refused };
}
/** The project the files go to cannot change while an upload is on its way, nor after anything was stored there. */
export const storeLocked = (uploading: boolean, stored: number) => uploading || stored > 0;
/** Some systems give .md files no type; the server takes the declared type, so say what the name says. */
const asText = (f: File) => (f.type ? f : new File([f], f.name, { type: /\.txt$/i.test(f.name) ? 'text/plain' : 'text/markdown' }));

// ---- answers
const bounds = (q: PlanQuestion): [number, number] => {
  const count = q.options?.length ?? 0;
  if (q.kind === 'single') return [1, 1];
  return [q.min_select ?? 1, q.max_select ?? count];
};
const boundsText = (q: PlanQuestion) => { const [lo, hi] = bounds(q); return lo === hi ? `請選 ${lo} 項` : `請選 ${lo} 到 ${hi} 項`; };
/** questions.validate_answer, in words. */
export function answerProblem(q: PlanQuestion, selected: string[], text: string): string | null {
  const n = [...text].length; // the server counts characters, not UTF-16 units
  if (n > ANSWER_MAX) return `回答的文字最多 ${ANSWER_MAX.toLocaleString('en-US')} 個字，目前 ${n.toLocaleString('en-US')} 個字。`;
  if (q.kind === 'text') return text.trim() ? null : '請輸入回答。';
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
  return { kind: 'working', text: p.failures > 0 && p.reason ? `AI 正在起草。${retryText(p)}` : 'AI 正在起草。完成後這裡會出現「載入新版本」，不會自動換頁。' };
}
export const draftDoneText = (revision: number | null | undefined) => (revision ? `AI 草稿已完成（版本 ${revision}）。` : 'AI 草稿已完成。');

export type DraftWatch = { kind: 'none' } | { kind: 'denied' } | { kind: 'watching'; current: ProjectProposal; unconfirmed: boolean };
/** The request the button sent (`sent`, the 201 answer) against what the re-reads say. A refusal ends the watch, so the 201 answer
 *  is not shown as "still working" for ever. `unconfirmed`: no re-read has succeeded yet. */
export function draftWatch(sent: ProjectProposal | null, live: { data?: ProjectProposal | null; error?: { status: number } }): DraftWatch {
  if (!sent) return { kind: 'none' };
  if (live.error && (live.error.status === 403 || live.error.status === 404)) return { kind: 'denied' };
  const fresh = live.data && live.data.id === sent.id ? live.data : null; // never the previous request's last answer
  return { kind: 'watching', current: fresh ?? sent, unconfirmed: !fresh && !!live.error };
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

export type Decision = 'create' | 'return' | 'reject';
/** A confirmation belongs to what was on screen when it was opened: that proposal, that version, that sentence. */
export type Pin = { action: Decision; id: string; version: number; text: string };
export const pinDecision = (action: Decision, p: ProjectProposal): Pin => ({ action, id: p.id, version: p.version, text: confirmText(action, p) });
/** Why an open confirmation may no longer be sent (the page re-read something else meanwhile), or null. */
export function pinProblem(pin: Pin, p: ProjectProposal, actions: ProposalAction[]): string | null {
  const ended = '這次確認已取消，沒有送出任何操作。';
  if (pin.id !== p.id) return `這個確認是針對另一個提案的。${ended}`;
  if (pin.version !== p.version) {
    return `這個提案在你確認之前已經被更新（你確認的是版本 ${pin.version}，現在是版本 ${p.version}）。${ended}請重新看過最新的內容後再決定。`;
  }
  if (!actions.some((a) => a.key === pin.action)) return `你現在不能再做這個操作（提案的狀態或你的權限已經改變）。${ended}`;
  return null;
}
/** The body of a confirmed decision: always the version that was confirmed, never the one the page holds now. */
export function decisionBody(pin: Pin, feedback: string): Record<string, unknown> {
  return pin.action === 'return' ? { expected_version: pin.version, feedback: feedback.trim() } : { expected_version: pin.version };
}

// ------------------------------------------------------------------ side queries: loading, failed, answered
export type AuxState = 'loading' | 'ready' | 'error';
/** A query the page needs but is not about (who am I, my role, the directory). Stale data with an error is the shared warning's job. */
export function auxState(q: { data?: unknown; error?: unknown }): AuxState {
  return q.data !== undefined ? 'ready' : q.error ? 'error' : 'loading';
}
/** The viewer's role on a project: "not a member" (403/404) is an answer. */
export function roleAuxState(q: { data?: unknown; error?: { status: number } }): AuxState {
  return q.error && (q.error.status === 403 || q.error.status === 404) ? 'ready' : auxState(q);
}
export function AuxProblem({ what, onRetry, testid }: { what: string; onRetry?: () => void; testid: string }) {
  return (
    <p className="banner p2-warn" data-testid={testid} role="alert">{what}{' '}
      {onRetry && <button type="button" className="link" data-testid={`${testid}-retry`} onClick={onRetry}>重試</button>}
    </p>
  );
}
/** After an action the page stays locked until it shows at least the version the server answered with. */
export const awaitingFresh = (version: number | null, p: { version: number } | null | undefined) => version !== null && !!p && p.version < version;
/** `/proposals?new=1` (the project page's "提出新專案" link). */
export function newEntry(wantsNew: boolean, me: AuxState, may: boolean): 'none' | 'wait' | 'open' | 'explain' {
  if (!wantsNew) return 'none';
  if (me !== 'ready') return 'wait';
  return may ? 'open' : 'explain';
}

// ------------------------------------------------------------------ retry keys
/** cyrb53: a short one-way fingerprint, so "is this the same submission?" can be asked without keeping what was typed. */
function fingerprint(text: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return `${(4294967296 * (2097151 & b) + (a >>> 0)).toString(36)}:${text.length}`;
}
/** Idempotency keys for one form. A key is reused only while the outcome of that same submission is unknown (lost answer, 5xx);
 *  once the server has said yes or no it is dropped, so the same text later is a new request. Nothing survives a page reload. */
export function submissionKeys() {
  let held: { sig: string; key: string } | null = null;
  return {
    keyFor(body: unknown): string {
      const sig = fingerprint(JSON.stringify(body));
      if (held?.sig !== sig) held = { sig, key: `web-${crypto.randomUUID()}` };
      return held.key;
    },
    /** Call with nothing when the request was accepted, with the error when it failed. */
    settle(e?: unknown): void { if (!e || !resultUnknown(e)) held = null; },
    snapshot(): { sig: string; key: string } | null { return held ? { ...held } : null; },
  };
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
/** The line under the button for the request it sent. Nothing here changes the page by itself: a finished draft offers a button. */
export function DraftStatusLine({ current, unconfirmed, revision, samePage, go, onLoad }: { current: ProjectProposal; unconfirmed?: boolean;
  revision?: number | null; samePage: boolean; go: (p: string) => void; onLoad: () => void }) {
  const progress = draftProgress(current);
  const done = progress.kind === 'done';
  return (
    <div className={progress.kind === 'failed' ? 'banner error' : 'banner p2-info'} data-testid="ai-draft-status" data-state={progress.kind}
      role={progress.kind === 'failed' ? 'alert' : 'status'}>
      <span>{done ? draftDoneText(revision) : progress.text}</span>{' '}
      {done && <button type="button" data-testid="ai-draft-load" onClick={onLoad}>{samePage ? '載入新版本' : '前往規格頁看新草稿'}</button>}{' '}
      <Link to={`/proposals/${current.id}`} go={go} testid="ai-draft-proposal-link">{progress.kind === 'question' ? '前往回答' : '查看這次起草的詳細狀態'}</Link>
      {done && samePage && (
        <span className="p2-line small" data-testid="ai-draft-unsaved">按「載入新版本」會重新載入這一頁：這一頁尚未儲存的內容（編輯中的規格、任務清單、還沒送出的留言）會消失，請先儲存或複製。</span>
      )}
      {unconfirmed && (
        <span className="p2-line small" data-testid="ai-draft-unconfirmed">目前連不到伺服器，還沒辦法確認這次起草的最新進度；會自動重試。</span>
      )}
    </div>
  );
}

/** "請 AI 起草": on the project's spec list (no specId) and in the spec studio (specId). Hidden when `role` may not ask. */
export function AiDraftButton({ projectId, specId, role, go }: { projectId: string; specId?: string; role: string | null | undefined;
  go: (p: string) => void }) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [sent, setSent] = useState<ProjectProposal | null>(null);
  // Set when a re-read of the request was refused: the role this page was given may be out of date, so it is asked again.
  const [denied, setDenied] = useState<{ role: string | null | undefined } | null>(null);
  const [revision, setRevision] = useState<number | null>(null);
  const [keys] = useState(submissionKeys);
  const pid = sent?.id;
  const [ms, setMs] = useState(0);
  const live = usePoll<ProjectProposal | null>(() => (pid ? api<ProjectProposal>(`/proposals/${pid}`) : Promise.resolve(null)), ms, [pid, ms]);
  const watch = draftWatch(sent, live);
  const current = watch.kind === 'watching' ? watch.current : null;
  const progress = current ? draftProgress(current) : null;
  const status = current?.status;
  useEffect(() => { setMs(pollMs(status)); }, [status]); // stop re-reading once the request is over
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (watch.kind !== 'denied') return;
    // Dropping `sent` ends this effect's own condition, so the answer below is guarded by the component, not by a cleanup.
    setSent(null); setOpen(false); setNote(''); setDenied({ role: undefined });
    api<Dashboard>(`/dashboard?project_id=${projectId}`)
      .then((d) => { if (mounted.current) setDenied((x) => x && { role: d.projects.find((p) => p.id === projectId)?.role ?? null }); })
      .catch(() => { if (mounted.current) setDenied((x) => x && { role: null }); }); // not confirmed: no button
  }, [watch.kind, projectId]);
  const doneSpec = progress?.kind === 'done' ? current?.spec_id : null;
  const doneRevision = progress?.kind === 'done' ? current?.revision_id : null;
  useEffect(() => {
    if (!doneSpec || !doneRevision) return undefined;
    let alive = true;
    api<{ items: SpecRevision[] }>(`/specs/${doneSpec}/revisions`)
      .then((r) => { if (alive) setRevision(r.items.find((x) => x.id === doneRevision)?.revision ?? null); })
      .catch(() => undefined); // the sentence then has no number
    return () => { alive = false; };
  }, [doneSpec, doneRevision]);

  const roleNow = denied ? denied.role : role;
  const may = canAskDraft(roleNow);
  if (!may && !denied) return null;
  const verb = specId ? '請 AI 修改' : '請 AI 起草';
  const problem = textProblem(note, '說明');
  const close = () => { setOpen(false); setErr(null); setNote(''); keys.settle(); }; // a cancelled form keeps nothing
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (problem) { setErr(problem); return; }
    const body = specId ? { note: note.trim(), spec_id: specId } : { note: note.trim() };
    setBusy(true); setErr(null);
    try {
      const p = await post<ProjectProposal>(`/projects/${projectId}/spec-drafts`, body, keys.keyFor(body));
      keys.settle();
      setRevision(null); setDenied(null); setSent(p);
      setOpen(false); setNote('');
    } catch (ex) {
      keys.settle(ex);
      if (mustForget(ex)) { setNote(''); setErr(`${errorText(ex)}說明欄位已清空。`); } else setErr(errorText(ex));
    } finally { setBusy(false); }
  };
  const samePage = !!specId && progress?.to === `/specs/${specId}`;
  // The spec page does not re-read on its own, so "載入新版本" loads it again; from the spec list it is an ordinary navigation.
  const load = () => { if (!progress?.to) return; if (samePage) window.location.assign(progress.to); else go(progress.to); };
  const working = progress?.kind === 'working';
  return (
    <div className="p2-ai-draft" data-testid="ai-draft" data-state={denied ? 'denied' : progress?.kind ?? (open ? 'open' : 'idle')}>
      {denied && (
        <p className="banner error" data-testid="ai-draft-denied" role="alert">找不到這次起草的紀錄，或你已經沒有這個專案的權限，所以無法再顯示它的進度。
          {denied.role === undefined ? '正在重新確認你的權限…' : may ? '' : '你目前不能在這個專案請 AI 起草。'}</p>
      )}
      {may && !open && !working && (
        <p className="controls">
          <button type="button" className="secondary" data-testid="ai-draft-open" onClick={() => { setOpen(true); setErr(null); }}>{verb}</button>
          <span className="muted small" data-testid="ai-draft-note">{AI_APPROVAL_NOTE}</span>
        </p>
      )}
      {may && open && !working && (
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
            <button type="button" className="secondary" data-testid="ai-draft-cancel" disabled={busy} onClick={close}>取消</button>
          </p>
        </form>
      )}
      {watch.kind === 'watching' && (
        <DraftStatusLine current={watch.current} unconfirmed={watch.unconfirmed} revision={revision} samePage={samePage} go={go} onLoad={load} />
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
const WHO_MAY_PROPOSE = '只有具備「專案建立者」角色的人，或任一專案的 owner，才能提出新專案。';

export function ProposalList({ items, me, names, go }: { items: ProjectProposal[]; me: Viewer | undefined; names: Names; go: (p: string) => void }) {
  if (items.length === 0) {
    return (
      <div className="card pad" data-testid="proposals-empty">
        <p><strong>目前沒有提案。</strong></p>
        <p className="muted">{PAGE_INTRO}</p>
        <p className="muted">{canPropose(me) ? '按上面的「提出新專案」開始。' : WHO_MAY_PROPOSE}</p>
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
              {isSpecDraftRequest(p) && <span className="muted small">　既有專案的規格草稿</span>}</td>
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

type Directory = { items: UserRow[]; next_page?: number | null };
/** User names for the owner column and the owner picker: only user_admin may read GET /users (50 a page). */
function useUserDirectory(me: Viewer | undefined, q = '') {
  const admin = !!me?.roles.includes('user_admin');
  const path = `/users?q=${encodeURIComponent(q)}`;
  const first = usePoll<Directory>(() => (admin ? api<Directory>(path) : Promise.resolve({ items: [] })), 0, [admin, q]);
  const [extra, setExtra] = useState<{ q: string; items: UserRow[]; next: number | null; failed: boolean } | null>(null);
  const mine = extra && extra.q === q ? extra : null; // pages after the first belong to one search
  const users = [...(first.data?.items ?? []), ...(mine?.items ?? [])];
  const next = mine ? mine.next : first.data?.next_page ?? null;
  const more = () => {
    if (!next) return;
    const had = mine?.items ?? [];
    api<Directory>(`${path}&page=${next}`)
      .then((r) => setExtra({ q, items: [...had, ...r.items], next: r.next_page ?? null, failed: false }))
      .catch(() => setExtra({ q, items: had, next, failed: true }));
  };
  const state: AuxState = !admin ? 'ready' : mine?.failed ? 'error' : auxState(first);
  return { users, names: Object.fromEntries(users.map((u) => [u.id, userLabel(u)])) as Names, state, hasMore: !!next, more,
    retry: () => { if (mine?.failed) more(); else first.reload(); } };
}

/** Who decides. user_admin picks from the directory; everyone else chooses 我自己 or types the other person's exact username. */
export function OwnerField({ me, choice, onChoice, query, onQuery, users, state, hasMore, onMore, onRetry }: { me: Viewer; choice: OwnerChoice;
  onChoice: (c: OwnerChoice) => void; query: string; onQuery: (q: string) => void; users: UserRow[]; state: AuxState; hasMore: boolean;
  onMore: () => void; onRetry: () => void }) {
  const directory = me.roles.includes('user_admin');
  const picked = choice.mode === 'user' ? { id: choice.id, label: choice.label } : null;
  const options = directory ? ownerOptions(users, me.id, picked) : [];
  return (
    <fieldset className="p2-fieldset" data-testid="proposal-owner-field">
      <legend>指定 owner（選填）</legend>
      <span className="muted small">owner 是決定要不要建立這個專案的人，建立後也是專案 owner。</span>
      {directory ? (
        <>
          <label>搜尋帳號或姓名
            <input data-testid="proposal-owner-search" value={query} onChange={(e) => onQuery(e.target.value)} placeholder="輸入帳號或姓名篩選" />
          </label>
          <label>交給誰
            <select data-testid="proposal-owner" value={picked?.id ?? ''} onChange={(e) => {
              const o = options.find((x) => x.id === e.target.value);
              onChoice(o ? { mode: 'user', id: o.id, label: o.label } : { mode: 'self' });
            }}>
              <option value="">我自己</option>
              {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
            </select>
          </label>
          {state === 'loading' && <span className="muted small" data-testid="proposal-owner-loading" role="status">載入使用者清單中…</span>}
          {state === 'error' && <AuxProblem testid="proposal-owner-problem" what="讀不到使用者清單，目前只能選已經列出的人。" onRetry={onRetry} />}
          {state === 'ready' && options.length === (picked ? 1 : 0) && <span className="muted small" data-testid="proposal-owner-none">沒有符合的其他帳號。</span>}
          {hasMore && state !== 'error' && (
            <span><button type="button" className="link" data-testid="proposal-owner-more" onClick={onMore}>載入更多帳號</button>
              <span className="muted small">　清單一次列 50 筆，也可以用上面的搜尋縮小範圍。</span></span>
          )}
        </>
      ) : (
        <>
          <label className="p2-check">
            <input type="radio" name="proposal-owner-mode" data-testid="proposal-owner-self" checked={choice.mode === 'self'}
              onChange={() => onChoice({ mode: 'self' })} />
            <span>我自己</span>
          </label>
          <label className="p2-check">
            <input type="radio" name="proposal-owner-mode" data-testid="proposal-owner-other" checked={choice.mode === 'username'}
              onChange={() => onChoice({ mode: 'username', username: '' })} />
            <span>指定別人（輸入對方的帳號名稱）</span>
          </label>
          {choice.mode === 'username' && (
            <label>對方的帳號名稱（要完全相同）
              <input data-testid="proposal-owner-username" value={choice.username} autoComplete="off" spellCheck={false} maxLength={200}
                onChange={(e) => onChoice({ mode: 'username', username: e.target.value })} placeholder="例如 wang.xiaoming" />
            </label>
          )}
        </>
      )}
      <span className="small" data-testid="proposal-owner-summary" data-mode={choice.mode} role="status">{ownerSummary(choice)}</span>
    </fieldset>
  );
}

function NewProposalForm({ me, go, onCancel }: { me: Viewer; go: (p: string) => void; onCancel: () => void }) {
  const [idea, setIdea] = useState('');
  const [owner, setOwner] = useState<OwnerChoice>({ mode: 'self' });
  const [ownerQuery, setOwnerQuery] = useState('');
  const [targetId, setTargetId] = useState('');
  const [files, setFiles] = useState<AttachmentMeta[]>([]);
  const [consent, setConsent] = useState(false);
  const [store, setStore] = useState('');
  const [stored, setStored] = useState(0); // files this form put into the project, whether or not they are still listed
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [notes, setNotes] = useState<string[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const target = useRef(''); // the project of this form's uploads, fixed when the first one starts
  const [keys] = useState(submissionKeys);
  const pickTarget = canPickTarget(me);
  const dir = useUserDirectory(me, ownerQuery);
  const targets = usePoll(() => (pickTarget ? api<{ items: TargetChoice[] }>('/repo-targets') : Promise.resolve({ items: [] as TargetChoice[] })), 0, [pickTarget]);
  const dash = usePoll(() => api<Dashboard>('/dashboard'), 0, []);
  const stores = (dash.data?.projects ?? []).filter((p) => canWrite(p.role));
  const storeId = target.current || store || stores[0]?.id || '';
  const locked = storeLocked(uploading, stored);
  const problem = textProblem(idea, '構想');

  const upload = async (list: FileList | null) => {
    if (!list || !storeId || uploading) return;
    const chosen = Array.from(list);
    const plan = planUploads(chosen, files.length);
    const said = [...plan.refused];
    const to = storeId;
    target.current = to;
    let kept = stored;
    setUploading(true); setErr(null); setNotes(said);
    for (const i of plan.take) {
      const f = chosen[i];
      try {
        const a = await uploadFile<AttachmentMeta>(to, asText(f));
        kept += 1;
        setStored(kept);
        if (a.sensitivity === 'secret') said.push(`${f.name}：偵測到疑似機密內容，不能送給模型，不會引用。檔案已經存進該專案的附件，這裡沒辦法刪除。`);
        else if (!TEXT_ATTACHMENT.includes(a.content_type)) said.push(`${f.name}：${errorText({ code: 'unsupported_type' })}不會引用。檔案已經存進該專案的附件。`);
        else setFiles((x) => (x.length >= ATTACH_MAX || x.some((y) => y.id === a.id) ? x : [...x, a]));
      } catch (ex) {
        said.push((ex as ApiError).status === 0 ? `${f.name}：連不到伺服器，無法確認有沒有上傳成功；這個檔案沒有加入。` : `${f.name}：${errorText(ex)}沒有加入。`);
      }
    }
    if (kept === 0) target.current = ''; // nothing went there: the project may still be changed
    setNotes([...said]);
    setUploading(false);
    if (fileRef.current) fileRef.current.value = '';
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const wrong = problem ?? ownerProblem(owner);
    if (wrong) { setErr(wrong); return; }
    const body = submitBody({ idea, ownerId: owner.mode === 'user' ? owner.id : '', ownerUsername: owner.mode === 'username' ? owner.username : '',
      targetId, attachmentIds: files.map((a) => a.id), consent });
    setBusy(true); setErr(null);
    try {
      const p = await post<ProjectProposal>('/proposals', body, keys.keyFor(body));
      keys.settle();
      go(`/proposals/${p.id}`);
    } catch (ex) {
      keys.settle(ex);
      if (mustForget(ex)) {
        setIdea(''); setFiles([]); setConsent(false);
        setErr(`${errorText(ex)}為了不留下機密內容，構想與附件的引用已經清空，請重新填寫。`);
      } else setErr(errorText(ex));
      setBusy(false);
    }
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

      <OwnerField me={me} choice={owner} onChoice={setOwner} query={ownerQuery} onQuery={setOwnerQuery} users={dir.users} state={dir.state}
        hasMore={dir.hasMore} onMore={dir.more} onRetry={dir.retry} />

      {pickTarget && (
        <label>既有 repo target（選填）
          <select data-testid="proposal-target" value={targetId} onChange={(e) => setTargetId(e.target.value)}>
            <option value="">不指定（之後再綁定）</option>
            {(targets.data?.items ?? []).map((t) => (
              <option key={t.id} value={t.id} disabled={!t.check_ok}>{t.connection_name}／{t.project_path}{t.check_ok ? '' : '（尚未通過連線檢查）'}</option>
            ))}
          </select>
          {auxState(targets) === 'loading' && <span className="muted small" data-testid="proposal-target-loading" role="status">載入 repo target 清單中…</span>}
          {auxState(targets) === 'error' && <AuxProblem testid="proposal-target-problem" what="讀不到 repo target 清單，可以先不指定。" onRetry={targets.reload} />}
          {targets.data && <span className="muted small">{targets.data.items.length === 0 ? '目前沒有任何 repo target，可以之後再綁定。' : '建立專案時會把這個 repo 綁到新專案。'}</span>}
        </label>
      )}

      <fieldset className="p2-fieldset" data-testid="proposal-attachments">
        <legend>附件（選填）</legend>
        {auxState(dash) === 'loading' && <p className="muted small" data-testid="proposal-attachments-loading" role="status">載入你的專案清單中…</p>}
        {auxState(dash) === 'error' && <AuxProblem testid="proposal-attachments-problem" what="讀不到你的專案清單，暫時不能附檔；不附檔仍然可以送出提案。" onRetry={dash.reload} />}
        {dash.data && stores.length === 0 && (
          <p className="muted small" data-testid="proposal-attachments-unavailable">附件要存放在一個你有編輯權限的既有專案底下；你目前沒有這樣的專案，所以這次不能附檔。</p>
        )}
        {stores.length > 0 && (
          <>
            <label>附件存放在哪個專案
              <select data-testid="proposal-attachment-project" value={storeId} disabled={locked} onChange={(e) => setStore(e.target.value)}>
                {stores.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
              {locked && <span className="muted small" data-testid="proposal-attachment-project-locked">已經有檔案上傳到這個專案，這張表單的附件都會放在這裡，不能再換。</span>}
            </label>
            <p className="muted small" data-testid="proposal-attachments-notice">{ATTACH_NOTICE}</p>
            <label>選擇檔案（純文字或 Markdown，每個最多 5 MiB，最多 {ATTACH_MAX} 個）
              <input ref={fileRef} data-testid="proposal-file" type="file" multiple accept=".txt,.md,.markdown,text/plain,text/markdown"
                disabled={uploading || files.length >= ATTACH_MAX} onChange={(e) => void upload(e.target.files)} />
            </label>
            {uploading && <p className="muted small" role="status">上傳中…</p>}
            {notes.length > 0 && (
              <ul className="banner p2-warn p2-notes" data-testid="proposal-file-notes" role="alert">{notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
            )}
            {files.length > 0 && (
              <ul className="p2-files" data-testid="proposal-file-list">
                {files.map((a) => (
                  <li key={a.id} data-testid="proposal-file-item">
                    <a href={`/api/v1/attachments/${a.id}/content`} target="_blank" rel="noopener noreferrer" data-testid="proposal-file-preview">{a.filename}</a>
                    <span className="muted small">（點檔名下載檢閱）</span>
                    <button type="button" className="link" data-testid="proposal-file-remove" aria-label={`不引用附件 ${a.filename}（檔案仍留在專案的附件裡）`}
                      onClick={() => setFiles((x) => x.filter((y) => y.id !== a.id))}>不引用</button>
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

/** `/proposals`: the list plus "提出新專案". `?new=1` opens the form at once for those who may propose. */
export function ProposalsPage({ go }: { go: (p: string) => void }) {
  const me = usePoll(() => api<Viewer>('/me'), 0, []);
  const list = usePoll(() => api<{ items: ProjectProposal[] }>('/proposals'), 15000, []);
  const { names } = useUserDirectory(me.data);
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useSearch();
  const meState = auxState(me);
  const may = canPropose(me.data);
  const entry = newEntry(search.get('new') === '1', meState, may);
  useEffect(() => {
    if (entry !== 'open') return;
    setOpen(true);
    setSearch({ new: null }, true); // the form is open now; a reload or the back button should not open it again
  }, [entry, setSearch]);
  if (list.error && !list.data) return <Denied error={list.error} />;
  return (
    <section data-testid="proposals-page" data-me={meState}>
      <h2>提案</h2>
      <p className="muted small" data-testid="proposals-intro">{PAGE_INTRO}{AI_APPROVAL_NOTE}</p>
      {meState === 'loading' && <p className="muted small" data-testid="proposals-me-loading" role="status">正在確認你能不能提出新專案…</p>}
      {meState === 'error' && <AuxProblem testid="proposals-me-problem" what="讀不到你的帳號資料，暫時無法確認你能不能提出新專案。" onRetry={me.reload} />}
      {entry === 'explain' && <p className="banner p2-info" data-testid="proposals-cannot-propose" role="status">你目前不能提出新專案：{WHO_MAY_PROPOSE}下面是你看得到的提案。</p>}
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

export type ActResult = { ok: boolean; code?: string };
type Act = (key: ActionKey, body?: Record<string, unknown>) => Promise<ActResult | void> | ActResult | void;

/** `busy`: any action of this page on its way (or its re-read): one lock for all of them. */
function AnswerForm({ p, busy, onAction }: { p: ProjectProposal; busy: string | null; onAction: Act }) {
  const q = p.question as PlanQuestion;
  const [selected, setSelected] = useState<string[]>([]);
  const [text, setText] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const toggle = (key: string, on: boolean) => setSelected((s) => (q.kind === 'single' ? [key] : on ? [...s, key] : s.filter((k) => k !== key)));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const problem = answerProblem(q, selected, text);
    setErr(problem);
    if (problem) return;
    const r = await onAction('answer', answerBody(q, selected, text, p.version));
    if (r && r.code === 'secret_detected') setText('');
  };
  return (
    <form className="p2-form" onSubmit={(e) => void submit(e)} data-testid="proposal-answer-form">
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
        <textarea data-testid="proposal-answer-text" rows={3} value={text} maxLength={ANSWER_MAX} onChange={(e) => setText(e.target.value)} />
        <span className="muted small" data-testid="proposal-answer-count">{[...text].length.toLocaleString('en-US')} / {ANSWER_MAX.toLocaleString('en-US')}</span>
      </label>
      <p className="muted small">回答會送給模型供應商，請不要貼密碼或金鑰。</p>
      {err && <Banner text={err} />}
      <p className="controls"><button type="submit" data-testid="proposal-answer-submit" disabled={!!busy}>{busy === 'answer' ? '送出中…' : '送出回答'}</button></p>
    </form>
  );
}

/** The confirmation of one pinned decision. With a `problem` there is nothing left to confirm: only the reason and a way out. */
export function ConfirmPanel({ pin, problem, busy, feedback, onFeedback, error, onYes, onNo }: { pin: Pin; problem: string | null; busy: boolean;
  feedback: string; onFeedback: (text: string) => void; error: string | null; onYes: () => void; onNo: () => void }) {
  return (
    <div className="card pad p2-confirm" role="alertdialog" aria-label="確認操作" data-testid="proposal-confirm" data-action={pin.action}
      data-version={pin.version} data-stale={problem ? 'true' : 'false'} onKeyDown={(e) => { if (e.key === 'Escape' && !busy) onNo(); }}>
      {problem ? (
        <>
          <p className="banner p2-warn" data-testid="proposal-confirm-stale" role="alert">{problem}</p>
          <p className="controls" key="stale"><button type="button" data-testid="proposal-confirm-no" autoFocus onClick={onNo}>知道了，重新看過</button></p>
        </>
      ) : (
        <>
          <p data-testid="proposal-confirm-text">{pin.text}</p>
          {pin.action === 'return' && (
            <label>給規劃 agent 的意見（必填）
              <textarea data-testid="proposal-feedback" rows={4} value={feedback} maxLength={TEXT_MAX} autoFocus required onChange={(e) => onFeedback(e.target.value)}
                placeholder="哪裡要改、為什麼。意見會送給模型供應商，請不要貼機密資料。" />
            </label>
          )}
          {error && <Banner text={error} />}
          <p className="controls">
            <button type="button" className={pin.action === 'reject' ? 'danger' : undefined} data-testid="proposal-confirm-yes" autoFocus={pin.action === 'create'}
              disabled={busy || (pin.action === 'return' && !feedback.trim())} onClick={onYes}>
              {busy ? '處理中…' : pin.action === 'create' ? '確定建立專案' : pin.action === 'return' ? '確定退回' : '確定拒絕'}</button>
            <button type="button" className="secondary" data-testid="proposal-confirm-no" autoFocus={pin.action === 'reject'} disabled={busy} onClick={onNo}>取消</button>
          </p>
        </>
      )}
    </div>
  );
}

function Decisions({ p, actions, busy, onAction }: { p: ProjectProposal; actions: ProposalAction[]; busy: string | null; onAction: Act }) {
  const [pin, setPin] = useState<Pin | null>(null);
  const [feedback, setFeedback] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const has = (k: ActionKey) => actions.some((a) => a.key === k);
  const show = (action: Decision) => { setPin(pinDecision(action, p)); setErr(null); };
  const close = () => { setPin(null); setErr(null); setFeedback(''); }; // a cancelled confirmation keeps nothing that was typed
  const problem = pin ? pinProblem(pin, p, actions) : null;
  const run = async () => {
    if (!pin || busy || pinProblem(pin, p, actions)) return; // checked again at the moment of sending
    if (pin.action === 'return') {
      const wrong = textProblem(feedback, '退回的意見');
      if (wrong) { setErr(wrong); return; }
    }
    const r = await onAction(pin.action, decisionBody(pin, feedback));
    if (r && (r.ok || r.code === 'secret_detected')) setFeedback('');
    setPin(null);
  };
  if (!pin && !has('accept') && !has('create') && !has('return') && !has('reject')) return null;
  return (
    <div data-testid="proposal-decisions">
      {pin === null && (
        <p className="controls">
          {has('accept') && <button type="button" data-testid="proposal-accept" disabled={!!busy}
            onClick={() => void onAction('accept', { expected_version: p.version })}>{busy === 'accept' ? '處理中…' : '受理，開始規劃'}</button>}
          {has('create') && <button type="button" data-testid="proposal-create" disabled={!!busy} onClick={() => show('create')}>建立專案</button>}
          {has('return') && <button type="button" className="secondary" data-testid="proposal-return" disabled={!!busy} onClick={() => show('return')}>退回重做</button>}
          {has('reject') && <button type="button" className="danger" data-testid="proposal-reject" disabled={!!busy} onClick={() => show('reject')}>拒絕</button>}
        </p>
      )}
      {pin !== null && (
        <ConfirmPanel pin={pin} problem={problem} busy={!!busy} feedback={feedback} onFeedback={setFeedback} error={err} onYes={() => void run()} onNo={close} />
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

/** One proposal as the viewer may see and act on it. No requests here: `onAction` does them. `meState`／`roleState` say whether
 *  "who am I" and "my role on the project" are known yet; until they are, the page does not claim there is nothing to do. */
export function ProposalView({ p, me, names, projectRole, busy, notice, error, onAction, go, meState = 'ready', roleState = 'ready', onRetry }: {
  p: ProjectProposal; me: Viewer | undefined; names: Names; projectRole?: string | null; busy: string | null; notice?: string | null;
  error?: string | null; onAction: Act; go: (p: string) => void; meState?: AuxState; roleState?: AuxState; onRetry?: () => void }) {
  const actions = proposalActions(p, me, projectRole);
  const can = (k: ActionKey) => actions.some((a) => a.key === k);
  const link = actions.find((a) => a.key === 'open_spec');
  const rows = taskRows(p.document?.proposal);
  const answers = Array.isArray(p.answers) ? p.answers : [];
  const optionLabel = (a: PlanAnswer, key: string) => a.question?.options?.find((o) => o.key === key)?.label ?? key;
  const access: AuxState = meState !== 'ready' ? meState : p.project_id && roleState !== 'ready' ? roleState : 'ready';
  const over = p.status === 'created' || p.status === 'drafted';
  let section: ReactNode = null;
  if (p.status === 'needs_input' && p.question) {
    section = (
      <div className="card pad" data-testid="proposal-question-card">
        <h3>規劃 agent 的問題</h3>
        <QuestionText q={p.question} />
        {can('answer') ? <AnswerForm key={p.version} p={p} busy={busy} onAction={onAction} />
          : access === 'ready' && <p className="muted small" data-testid="proposal-question-waiting">{p.question.requires_owner ? '這一題要由 owner 回答。' : '等提出的人或指定的 owner 回答。'}</p>}
      </div>
    );
  }
  return (
    <div data-testid="proposal-page" data-state={p.status} data-version={p.version} data-access={access}>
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
        {isSpecDraftRequest(p) && (
          <p className="muted small" data-testid="proposal-spec-draft-request">這是既有專案的規格草稿請求。
            {!over && p.spec_id && projectRole && <Link to={`/specs/${p.spec_id}`} go={go}>開啟規格頁</Link>}</p>
        )}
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
        {access === 'loading' && <p className="muted" data-testid="proposal-access-loading" role="status">正在確認你的權限…</p>}
        {access === 'error' && <AuxProblem testid="proposal-access-problem" what="讀不到你的帳號資料或你在這個專案的角色，暫時無法確認你可以做哪些事。" onRetry={onRetry} />}
        <Decisions key={p.id} p={p} actions={actions} busy={busy} onAction={onAction} />
        {link?.href && <p><Link to={link.href} go={go} testid="proposal-open-spec">{link.label}</Link></p>}
        {over && p.spec_id && !link && access === 'ready' && (
          <p className="muted" data-testid="proposal-no-spec-access">你不是這個專案的成員，所以這裡沒有規格頁的連結；需要的話請專案 owner 把你加進專案。</p>
        )}
        {actions.length === 0 && access === 'ready' && <p className="muted" data-testid="proposal-no-actions">{pollMs(p.status) > 0 ? '目前沒有你可以做的動作。' : '這個提案已經結束。'}</p>}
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
  // One lock for every action: while a request is on its way, and after it until the page shows the version it produced.
  const flying = useRef(false);
  const [fresh, setFresh] = useState<number | null>(null);
  const waiting = awaitingFresh(fresh, q.data);
  const failed = !!q.error;
  useEffect(() => { if (fresh !== null && (!waiting || failed)) setFresh(null); }, [fresh, waiting, failed]);
  const act: Act = async (key, body) => {
    if (flying.current || waiting) return { ok: false };
    flying.current = true;
    setBusy(key); setNotice(null); setError(null);
    try {
      const next = await api<ProjectProposal>(`/proposals/${proposalId}/${key}`, { method: 'POST', body: JSON.stringify(body ?? {}) });
      setNotice(DONE_TEXT[key] ?? null);
      if (typeof next?.version === 'number') setFresh(next.version);
      q.reload();
      return { ok: true };
    } catch (ex) {
      const e = ex as ApiError;
      setError(errorText(e, key === 'answer' ? 'answer' : undefined));
      if (e.status === 409) {
        const now = Number(e.details?.current_version);
        if (Number.isFinite(now)) setFresh(now);
      }
      if (e.status === 409 || e.status === 0) q.reload();
      return { ok: false, code: e.code };
    } finally { flying.current = false; setBusy(null); }
  };
  return (
    <section>
      <nav className="crumb muted small" data-testid="proposal-crumb"><Link to="/proposals" go={go}>提案</Link><span className="sep">›</span><span>提案內容</span></nav>
      <h2>提案</h2>
      {q.error && !q.data ? <Denied error={q.error} />
        : !q.data ? <p className="muted" data-testid="proposal-loading" role="status">載入中…</p>
          : <ProposalView p={q.data} me={me.data} names={names} projectRole={projectRole} busy={busy ?? (waiting ? 'refresh' : null)} notice={notice}
            error={error} onAction={act} go={go} meState={auxState(me)} roleState={roleAuxState(roleQ)}
            onRetry={() => { me.reload(); roleQ.reload(); }} />}
    </section>
  );
}
