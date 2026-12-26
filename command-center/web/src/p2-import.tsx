// 匯入既有專案精靈 (W5, ADR-0024 §2.4). `/projects/import`: the imports the caller may see (cursor pages) and 「開始匯入」
// from GET /imports/targets; `/projects/import/:id`: the seven steps, each done / todo / blocked with its reason, read from the
// Engine on every load so a reload or another person resumes where the import is. Every decision about what a step shows and
// which actions it offers is a pure function below (tests/web-unit/p2-import.spec.ts); the components only render them.
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError, post, put, type Agent } from './api';
import { AGENT_LABEL, Banner, Denied, fmt, Link, usePoll } from './common';
import type { Me } from './login';
import './p2-import.css';

// ---------------------------------------------------------------- API shapes (docs/dev/reviews/P2-FIX-E5.report.md「API 形狀」)
export type StepKey = 'repo' | 'assess' | 'board' | 'repository' | 'grants' | 'agents' | 'spec';
export type ImportAgent = { id: string; unix_user: string; capabilities: string[]; state: string; available: boolean };
export type ImportStep = { step: number; key: StepKey | string; status: 'done' | 'todo' | 'blocked' | string; reason: string | null; code: string | null;
  first_task_suggestion?: string | null; project_id?: string; board_id?: string | null; additive_only?: boolean;
  grants?: { username: string; role: string }[]; assigned_agents?: ImportAgent[]; available_agents?: ImportAgent[]; missing_capabilities?: string[];
  hint?: string | null; mode?: 'ai' | 'self' | null; request_id?: string | null; spec_state?: SpecState | null; revision_id?: string | null;
  plan_agent_available?: boolean };
export type SpecState = 'requested' | 'planning' | 'needs_input' | 'failed' | 'drafted';
export type AssessmentItem = { name: string; status: 'pass' | 'fail' | 'warn' | 'unknown' | string; detail: string; value: unknown; consequence: string | null };
export type Assessment = { complete: boolean; checked_at: string | null; error: string | null; first_task_suggestion: string | null; items: AssessmentItem[] };
export type ImportTarget = { id: string; connection_name: string; project_path: string; gitlab_project_id: number; check_ok: boolean; selectable: boolean };
export type ProjectImport = { id: string; view: 'full'; created_by: string | null; created_at: string; updated_at: string; project_id: string | null;
  repo_target: ImportTarget | null; assessment: Assessment | null; steps: ImportStep[]; complete: boolean; next_step: number | null; can_edit: boolean };
export type ImportFleetView = { id: string; view: 'fleet_admin'; project_id: string | null; project_name: string | null; steps: ImportStep[] };
export type AnyImport = ProjectImport | ImportFleetView;
export type ImportPageData = { items: ProjectImport[]; next_cursor: string | null };
export type TargetChoice = { id: string; connection_name: string; project_path: string; gitlab_project_id: number; selectable: boolean;
  reason: string | null; checked_at: string | null };

// ---------------------------------------------------------------- labels
export const STEP_LABEL: Record<string, string> = {
  repo: '選 repo', assess: '評估', board: '看板', repository: 'Repository', grants: '授權', agents: 'Agent', spec: '第一份規格',
};
export const STATUS_LABEL: Record<string, string> = { todo: '待辦', done: '完成', blocked: '受阻', skipped: '略過' };
/** `code` of a step that is not done → what it means for the person looking at it. */
export const CODE_TEXT: Record<string, string> = {
  needs_board: '要先完成第 3 步「看板」才能做這一步',
  needs_fleet_admin: '需要 fleet 管理員完成這一步',
  binding_locked: '專案已經開工，repo 綁定不能再改',
  target_not_checked: '綁定 repo 需要這個 repo target 的測試連線全部通過',
  spec_requested: '已請求 AI 起草，等待規劃 agent 領取',
  spec_planning: '規劃 agent 正在起草',
  spec_needs_input: '規劃 agent 有問題要你回答',
  spec_failed: 'AI 起草失敗，可以再請一次或改成自己寫',
};
export function codeText(code: string | null | undefined): string | null {
  if (!code) return null;
  return CODE_TEXT[code] ?? '受阻（原因代碼未知，請重新整理或聯絡管理員）';
}
export const ITEM_LABEL: Record<string, string> = {
  has_main: '有 main 分支', main_protected: 'main 受保護', has_ci: '有 CI 設定', has_test_command: '有測試指令', repo_size: 'repo 大小',
  open_mrs: '未合併的 MR',
};
const ITEM_STATUS: Record<string, string> = { pass: '通過', fail: '不合格', warn: '注意', unknown: '無法評估' };
export const itemStatusText = (s: string): string => ITEM_STATUS[s] ?? '無法評估';
export const SPEC_STATE_LABEL: Record<SpecState, string> = { requested: '已請求', planning: '規劃中', needs_input: '等待回答', failed: '失敗', drafted: '完成' };
const SPEC_STATES: SpecState[] = ['requested', 'planning', 'needs_input', 'failed', 'drafted'];
/** Repo 設定's 測試連線 items (same names as web/src/repos.tsx, which is not this package's file). */
const CHECK_LABEL: Record<string, string> = {
  secrets: 'Secret 檔案', tls: 'TLS／CA', token: 'Token', project: 'GitLab project', permission: 'Broker 權限', main_protected: 'main 保護',
  webhook: 'Webhook', ci: 'CI 設定',
};
const LIST_KEYS = ['backlog', 'ready', 'running', 'waiting', 'review', 'done'] as const;
type ListKey = (typeof LIST_KEYS)[number];
const COLUMN_LABEL: Record<ListKey, string> = { backlog: 'Backlog', ready: 'Ready', running: 'Running', waiting: '等待處理', review: 'Review', done: 'Done' };
const ROLES = ['owner', 'operator', 'viewer'] as const;
const ROLE_LABEL: Record<string, string> = { owner: 'owner（核准、管理成員）', operator: 'operator（建立與操作任務）', viewer: 'viewer（唯讀）' };
/** fleet.HELD: an agent in one of these states is assigned but takes no work. */
const HELD = new Set(['draining', 'disabled', 'quarantined', 'auth_required']);

// ---------------------------------------------------------------- errors
const CONFLICT_TEXT: Record<string, string> = {
  assessment_superseded: '之後又開始了另一次評估，這次的結果沒有保存；已重新讀取最新狀態。',
  target_changed: '評估期間 repo target 的連線設定或測試連線結果變了，這次的結果沒有保存；已重新讀取，請再評估一次。',
  target_not_checked: '這個 repo target 的測試連線還沒通過：請 repo_admin 到「Repo 設定」修正並重跑測試連線後再試。',
  board_not_available: '這個看板不能用：可能看板不存在、你在 Planka 上不是這個看板的「編輯者」成員（或你的帳號沒有連結 Planka 身分），'
    + '或 Command Center 的 Planka service user 不是它的成員。請看板管理者把你設為編輯者、並把 service user 加入看板後再試，或改成建立新看板。',
  board_already_bound: '這個看板已經是另一個專案的看板了：請選別的看板，或建立新看板。',
  import_has_board: '這個匯入已經有看板了，不能再換；已重新讀取。',
  needs_board: '請先完成第 3 步：建看板。',
  binding_locked: '專案已經開工，repo 綁定不能再改。',
  spec_draft_in_progress: 'AI 正在起草第一份規格：等它完成或失敗後才能改選「我自己寫」。',
};

function badRequestText(e: ApiError): string {
  const d = (e.details ?? {}) as Record<string, unknown>;
  const m = e.message ?? '';
  const who = typeof d.username === 'string' ? d.username : '';
  switch (d.field) {
    case 'grants':
      if (m.includes('unknown or disabled')) return `找不到帳號「${who}」，或這個帳號已停用。`;
      if (m.includes('own grant')) return '不能在這裡改自己的權限。';
      if (m.includes('listed twice')) return `「${who}」重複列了兩次。`;
      return '授權的格式不對：每一筆要有帳號與角色（owner／operator／viewer），一次最多 50 筆。';
    case 'name': return '看板名稱要 1–100 個字。';
    case 'list_mapping': return '六個欄位都要對應到這個看板上各自不同的 list（填 Planka 的 list id）。';
    case 'board_id': return '看板 id 要是 Planka 的數字 id。';
    case 'mode': return '請選擇一種做法。';
    case 'agent_ids': return m.includes('unknown agent') ? '有 agent 已不存在，請重新整理後再選。' : '一次最多指派 50 個 agent。';
    case 'note': return '補充說明最多 2000 個字。';
    case 'repo_target_id': return '請選擇一個 repo target。';
    default: return '輸入有誤，請檢查後再送出。';
  }
}

/** Any error of this wizard as a sentence a person can act on (never the Engine's English message). */
export function errorText(e: unknown): string {
  const x = e instanceof ApiError ? e : new ApiError(-1, 'internal', '');
  const d = (x.details ?? {}) as Record<string, unknown>;
  if (x.status === 0) return 'Engine 目前無法連線，請稍後再試。';
  if (x.status === 403) return d.code === 'needs_fleet_admin' ? '需要 fleet 管理員完成這一步：請把這一頁的網址轉給 fleet 管理員。' : '你沒有權限執行這個動作。';
  if (x.status === 404) return '找不到這筆匯入，或你沒有權限。';
  if (x.status === 409) return CONFLICT_TEXT[x.code] ?? '操作和目前的狀態衝突，已重新讀取，請再試一次。';
  if (x.status === 422 && x.code === 'secret_detected') {
    return '補充說明疑似含有密碼、金鑰或其他敏感資訊，系統沒有送出也沒有保存，欄位已清空。請移除敏感資訊後重新填寫。';
  }
  if (x.status === 400 || x.status === 422) return badRequestText(x);
  if (x.status === 429) return '操作太頻繁，請稍後再試。';
  if (x.status === 502) return '外部服務（Planka 或 GitLab）暫時無法連線，請稍後再試。';
  if (x.status === 503) return '服務還沒設定完成，請聯絡管理員。';
  if (x.status >= 500) return '伺服器發生錯誤，請稍後再試。';
  return '操作失敗，請稍後再試。';
}

/** After this error the page re-reads the import: the state on the server is not what the page showed. */
export const reloadAfter = (e: unknown): boolean => e instanceof ApiError && [403, 404, 409].includes(e.status);

/** Errors after which the page re-reads the import are shown above the steps, not in the step's panel: the re-read can move the
 * open step (e.g. assessment_superseded turns step 2 done and opens step 3), which unmounts the panel and its message. */
export const errorPlace = (e: unknown): 'page' | 'panel' => (reloadAfter(e) ? 'page' : 'panel');

// ---------------------------------------------------------------- pure decisions
export const canImport = (roles: string[] | undefined): boolean => !!roles && (roles.includes('project_creator') || roles.includes('repo_admin'));

export function targetsState(items: TargetChoice[]): 'none' | 'none_selectable' | 'ok' {
  if (items.length === 0) return 'none';
  return items.some((t) => t.selectable) ? 'ok' : 'none_selectable';
}

export type Action = 'assess' | 'create_board' | 'bind_board' | 'bind_repository' | 'open_repo_settings' | 'add_grants' | 'keep_grants'
  | 'assign_agents' | 'keep_agents' | 'share_link' | 'spec_ai' | 'spec_self' | 'open_proposal';
/** `owner`: the person is (still) an owner of the import's project, or there is no project yet. Anything but `true` hides the writes of
 * steps 4, 5 and 7, which the Engine allows to project owners only. */
export type StepCtx = { canEdit: boolean; fleetAdmin: boolean; owner?: boolean };
export type StepView = { key: string; n: number; label: string; status: string; statusLabel: string; codeText: string | null; reason: string | null;
  actions: Action[] };

/** Step object (as the Engine sent it) → what the page shows and which actions it offers to this person. `canEdit` = the import's
 * `can_edit` (the starter, still allowed to import); `fleetAdmin` = the person holds fleet_admin (step 6 only). */
export function stepView(st: ImportStep, ctx: StepCtx): StepView {
  const base = { key: st.key, n: st.step, label: STEP_LABEL[st.key] ?? st.key, status: st.status, statusLabel: STATUS_LABEL[st.status] ?? '狀態不明',
    codeText: st.status === 'done' ? null : codeText(st.code), reason: st.status === 'done' ? null : st.reason };
  const open = st.status === 'todo' || st.status === 'done';
  const owns = ctx.canEdit && ctx.owner === true;
  const actions: Action[] = [];
  if (st.status in STATUS_LABEL && st.status !== 'skipped') {
    switch (st.key) {
      case 'assess':
        if (ctx.canEdit && open) actions.push('assess');
        break;
      case 'board':
        if (ctx.canEdit && st.status === 'todo') actions.push('create_board', 'bind_board');
        break;
      case 'repository':
        if (owns && st.status === 'todo') actions.push('bind_repository');
        if (owns && st.status === 'blocked' && st.code === 'target_not_checked') actions.push('open_repo_settings', 'bind_repository');
        break;
      case 'grants':
        if (owns && open) actions.push('add_grants');
        if (owns && st.status === 'todo') actions.push('keep_grants');
        break;
      case 'agents':
        if (st.code === 'needs_fleet_admin') actions.push('share_link');
        else if (ctx.fleetAdmin && open) actions.push(...(st.status === 'todo' ? ['assign_agents', 'keep_agents'] as Action[] : ['assign_agents'] as Action[]));
        break;
      case 'spec':
        if (!owns || st.status !== 'todo') break;
        if (!st.mode || st.spec_state === 'failed') actions.push('spec_ai', 'spec_self');
        else if (st.spec_state === 'needs_input' && st.request_id) actions.push('open_proposal');
        break;
      default:
        break;
    }
  }
  return { ...base, actions };
}

/** The step shown expanded when the page opens: the Engine's next step; none when everything is done (the finished page). */
export function openStepOf(imp: AnyImport): number | null {
  if (imp.view === 'fleet_admin') return imp.steps[0]?.step ?? null;
  return imp.next_step ?? null;
}

/** Step 7 is waiting for the planning agent: the page re-reads it on its own. */
export const specInProgress = (st: ImportStep | undefined): boolean =>
  !!st && st.status !== 'done' && ['requested', 'planning', 'needs_input'].includes(st.spec_state ?? '');

/** Step 4 `target_not_checked`: the 測試連線 items that did not pass, as named on the Repo 設定 page. */
export function failedChecks(reason: string | null | undefined): string[] {
  const m = (reason ?? '').match(/目前沒通過：([^。]+)。/);
  if (!m) return [];
  return m[1].split('、').map((x) => x.trim()).filter(Boolean).map((x) => CHECK_LABEL[x] ?? x);
}

export type AgentChoice = { id: string; unix_user: string; capabilities: string[]; state: string; available: boolean; covers: string[] };
/** Step 6: the agents already allowed on the project and the ones that can still be added, each marked with the missing
 * capabilities (dev / review / validation) it would bring. `all` = GET /agents (fleet_admin sees every agent). */
export function agentChoices(st: ImportStep, all: Agent[] | undefined): { assigned: ImportAgent[]; assignable: AgentChoice[]; missing: string[] } {
  const assigned = st.assigned_agents ?? [];
  const missing = st.missing_capabilities ?? [];
  const taken = new Set(assigned.map((a) => a.id));
  const assignable = (all ?? []).filter((a) => !taken.has(a.id)).map((a) => {
    const available = !HELD.has(a.state);
    return { id: a.id, unix_user: a.unix_user, capabilities: a.capabilities, state: a.state, available,
      covers: available ? missing.filter((c) => a.capabilities.includes(c)) : [] };
  });
  return { assigned, assignable, missing };
}

export function boardNameProblem(name: string): string | null {
  const n = name.trim();
  if (!n) return '請輸入看板名稱。';
  if (n.length > 100) return '看板名稱要 1–100 個字。';
  return null;
}

export function mappingProblem(boardId: string, m: Record<string, string>): string | null {
  const b = boardId.trim();
  if (!b) return '請輸入看板 id。';
  if (!/^\d{1,30}$/.test(b)) return '看板 id 要是 Planka 的數字 id。';
  for (const k of LIST_KEYS) {
    const v = (m[k] ?? '').trim();
    if (!v) return `請填「${COLUMN_LABEL[k]}」欄對應的 list id。`;
    if (!/^\d{1,30}$/.test(v)) return `「${COLUMN_LABEL[k]}」欄的 list id 要是數字。`;
  }
  if (new Set(LIST_KEYS.map((k) => m[k].trim())).size !== LIST_KEYS.length) return '每一欄要對應到不同的 list。';
  return null;
}

/** An empty list is valid: PUT /grants with [] records step 5 done without adding anyone (「不新增，完成這一步」). */
export function grantProblem(rows: { username: string; role: string }[], me: string): string | null {
  const seen = new Set<string>();
  for (const r of rows) {
    const u = r.username.trim();
    if (!u) return '帳號不能空白。';
    if (!(ROLES as readonly string[]).includes(r.role)) return '角色只能是 owner、operator 或 viewer。';
    if (u === me) return '不能在這裡改自己的權限。';
    if (seen.has(u)) return `「${u}」重複列了兩次。`;
    seen.add(u);
  }
  return null;
}

export const shareUrl = (origin: string, id: string): string => `${origin}/projects/import/${id}`;
export const doneLinks = (projectId: string): { specs: string; tasks: string } =>
  ({ specs: `/projects/${projectId}/specs`, tasks: `/tasks?project_id=${encodeURIComponent(projectId)}` });

// ---------------------------------------------------------------- starting an import (RW5 #1, #9)
/** The answer to a start never arrived (offline, 5xx, unreadable): the Engine may have created the import. */
const outcomeUnknown = (e: unknown): boolean => !(e instanceof ApiError) || e.status === 0 || e.status >= 500 || e.code === 'invalid_json';
export const START_UNKNOWN = '無法確認匯入是否已經開始（連線中斷或伺服器沒有回應），已重新讀取清單。'
  + '如果清單裡沒有這筆，再按一次同一列的「開始匯入」會沿用同一次請求，不會重複建立。';
function startErrorText(e: unknown): string {
  if (e instanceof ApiError && e.status === 404) return '找不到這個 repo target（可能已被刪除），或你沒有權限；已重新讀取清單。';
  return errorText(e);
}
export type StartOutcome = { kind: 'ok'; id: string } | { kind: 'unknown' | 'failed'; text: string } | { kind: 'gone' };
/** One start submission = one Idempotency-Key. The key is kept while the outcome is unknown, so pressing 「開始匯入」 on the same row
 * again replays the same request (the Engine returns the import it already created); it is dropped after a success, a definite
 * refusal (4xx) or when another target is chosen. After `cancel()` (the page was left) a late answer navigates nowhere. */
export function createStarter(send: (targetId: string, key: string) => Promise<{ id: string }>, fresh: () => string = () => `web-${crypto.randomUUID()}`) {
  let pending: { target: string; key: string } | null = null;
  let gone = false;
  return {
    async start(target: string): Promise<StartOutcome> {
      if (!pending || pending.target !== target) pending = { target, key: fresh() };
      const mine = pending;
      try {
        const res = await send(target, mine.key);
        if (pending === mine) pending = null;
        return gone ? { kind: 'gone' } : { kind: 'ok', id: res.id };
      } catch (e) {
        const unknown = outcomeUnknown(e);
        if (!unknown && pending === mine) pending = null;
        if (gone) return { kind: 'gone' };
        return unknown ? { kind: 'unknown', text: START_UNKNOWN } : { kind: 'failed', text: startErrorText(e) };
      }
    },
    cancel() { gone = true; },
  };
}

// ---------------------------------------------------------------- re-reading the import (RW5 #3)
/** While the planning agent drafts step 7 the page re-reads every 5 s, otherwise every 15 s. */
export const pollInterval = (imp: AnyImport | undefined): number => (imp && specInProgress(imp.steps.find((x) => x.key === 'spec')) ? 5000 : 15000);

export type Timers = { set: (fn: () => void, ms: number) => number; clear: (id: number | undefined) => void };
/** One re-reader: the next request is scheduled only after the previous one ended (a slow answer is applied, never dropped, and
 * requests never overlap); `reload()` during a request runs one more right after it. 401/403/404 stop the schedule (denial is final);
 * other errors keep the last interval. After `stop()` nothing is applied or scheduled. */
export function createPoller<T>(o: { fetch: () => Promise<T>; interval: (d: T | undefined) => number; onData: (d: T) => void;
  onError: (e: ApiError) => void; timers: Timers }) {
  let stopped = false;
  let busy = false;
  let again = false;
  let timer: number | undefined;
  let last: T | undefined;
  const tick = async (): Promise<void> => {
    timer = undefined;
    busy = true;
    let final = false;
    try {
      const d = await o.fetch();
      if (stopped) return;
      last = d;
      o.onData(d);
    } catch (e) {
      if (stopped) return;
      const error = e instanceof ApiError ? e : new ApiError(-1, 'internal', '');
      final = [401, 403, 404].includes(error.status);
      o.onError(error);
    } finally {
      busy = false;
    }
    if (stopped) return;
    if (again) { again = false; void tick(); return; }
    const ms = o.interval(last);
    if (!final && ms > 0) timer = o.timers.set(() => void tick(), ms);
  };
  return {
    start() { stopped = false; void tick(); },
    reload() {
      if (stopped) return;
      if (busy) { again = true; return; }
      o.timers.clear(timer);
      void tick();
    },
    stop() { stopped = true; o.timers.clear(timer); timer = undefined; },
  };
}

// ---------------------------------------------------------------- who may write (RW5 #4)
/** Whether the signed-in person is an owner of the import's project, from step 5's member list. `n/a`: no project yet (step 3 is
 * the starter's own); `unknown`: the identity or the member list is missing — treated like `no` (writes hidden). */
export function ownerState(imp: ProjectImport, me: Me | null): 'yes' | 'no' | 'unknown' | 'n/a' {
  if (!imp.project_id) return 'n/a';
  const grants = imp.steps.find((x) => x.key === 'grants')?.grants;
  if (!me || !grants) return 'unknown';
  return grants.some((g) => g.username === me.username && g.role === 'owner') ? 'yes' : 'no';
}

// ---------------------------------------------------------------- confirmations (RW5 #5)
const DEFAULT_GRANTS = '若使用者管理員設了預設授權，那些帳號也會自動取得這個專案的權限（建立後可在第 5 步或專案的「成員」頁查看與調整）。';
export function boardConfirmText(mode: 'create' | 'existing', name: string, boardId: string): string {
  return mode === 'create'
    ? `將在 Planka 建立新看板「${name.trim()}」並建立同名專案，你會是這個專案的 owner。${DEFAULT_GRANTS}`
    : `將把 Planka 看板 ${boardId.trim()} 綁定成新專案，你會是這個專案的 owner；這個看板上人手建的卡片維持原狀，系統不會動它們。${DEFAULT_GRANTS}`;
}

/** GET /projects/{id}/repository (the project Repository page's binding). */
export type RepoBinding = { project_id: string; repo_binding: 'local' | 'gitlab' | null; locked: boolean; can_change: boolean;
  target: { id: string; connection_name: string; project_path: string; gitlab_project_id: number; check_ok: boolean; web_url: string | null } | null };
/** Step 4 confirmation: the project's binding now (`null` = it could not be read) and what it becomes. */
export function repositoryConfirmText(cur: RepoBinding | null, path: string): string {
  const after = `之後整個專案（包括其他人建立的任務）都從 ${path} 取程式碼。`;
  if (!cur) return `無法讀取專案目前的 repo 綁定。確認後專案會綁定 ${path}；如果專案原本綁了別的 repo，會被換成 ${path}，${after}`;
  if (cur.repo_binding === null) return `專案目前沒有綁定 repo。確認後會綁定 ${path}（和專案 Repository 頁的綁定相同）。`;
  if (cur.repo_binding === 'local') return `專案目前使用本機 repo（local）。確認後會換成 GitLab 的 ${path}，${after}`;
  const now = cur.target?.project_path;
  if (now === path) return `專案目前已經綁定 ${path}，確認後維持這個綁定。`;
  return `專案目前綁定的是 ${now ?? '另一個 GitLab project'}${cur.target ? `（連線 ${cur.target.connection_name}）` : ''}。確認後會換成 ${path}，${after}`;
}

// ---------------------------------------------------------------- step 7 note (RW5 #6)
/** The note leaves the form before the request goes out: if the Engine refuses it as sensitive (422 secret_detected) it is not left
 * in the text area to be sent again as is. */
export async function sendSpecAi(note: string, clear: () => void, send: (note: string | null) => Promise<unknown>): Promise<unknown> {
  const snapshot = note.trim();
  clear();
  return send(snapshot ? snapshot : null);
}

// ---------------------------------------------------------------- step 2 result (RW5 #7)
/** POST /assess answers 200 also when the assessment could not finish (complete: false): say so instead of 「評估完成」. */
export function assessOutcome(imp: ProjectImport): { ok: boolean; text: string } {
  const a = imp.assessment;
  if (a?.complete) return { ok: true, text: '評估完成。' };
  return { ok: false, text: `這次評估沒有完成：${a?.error ?? '原因不明'}。請確認問題後重新評估。` };
}
/** The test tool line: found / definitely none / unknown (the assessment did not get to read CI, package.json, Makefile). */
export function toolText(item: AssessmentItem | undefined): { tool: string | null; state: 'found' | 'none' | 'unknown'; text: string } {
  if (item && (item.status === 'pass' || item.status === 'warn') && typeof item.value === 'string' && item.value) {
    return { tool: item.value, state: 'found', text: item.value };
  }
  if (item && item.status === 'fail') return { tool: null, state: 'none', text: '沒有偵測到（CI、package.json、Makefile 都沒有已知的測試指令）' };
  return { tool: null, state: 'unknown', text: '無法判斷（這次評估沒有讀到 CI、package.json 或 Makefile）' };
}

// ---------------------------------------------------------------- step 5 account suggestions (RW5 #8)
export type PeoplePage = { items: { username: string; disabled: boolean }[]; next_page: number | null };
export const usersQuery = (q: string, page: number): string => `/users?q=${encodeURIComponent(q)}&page=${page}`;
export function peopleState(r: { data?: PeoplePage; error?: unknown }): 'loading' | 'empty' | 'error' | 'ok' {
  if (r.data) return r.data.items.some((p) => !p.disabled) ? 'ok' : 'empty';
  return r.error ? 'error' : 'loading';
}

// ---------------------------------------------------------------- small pieces
type Go = (p: string) => void;

/** The page-level message of the wizard (errors after which the import is re-read; see `errorPlace`). */
const Flash = createContext<((text: string | null) => void) | null>(null);

type Done<T> = string | ((result: T) => { notice?: string; err?: string });
function useAction(reload: () => void) {
  const flash = useContext(Flash);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const run = async <T,>(fn: () => Promise<T>, done?: Done<T>): Promise<boolean> => {
    setBusy(true); setErr(null); setNotice(null); flash?.(null);
    try {
      const result = await fn();
      const out = typeof done === 'function' ? done(result) : { notice: done };
      if (out.notice) setNotice(out.notice);
      if (out.err) setErr(out.err);
      reload();
      return true;
    } catch (e) {
      if (errorPlace(e) === 'page' && flash) flash(errorText(e));
      else setErr(errorText(e));
      if (reloadAfter(e)) reload();
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, err, notice, run, setErr };
}

function Feedback({ err, notice, testid }: { err: string | null; notice: string | null; testid: string }) {
  return (
    <>
      {err && <div className="banner error" role="alert" data-testid={`${testid}-error`}>{err}</div>}
      {notice && <p className="imp-notice" role="status" data-testid={`${testid}-notice`}>{notice}</p>}
    </>
  );
}

/** Operations that affect other people are confirmed first; the text names who and what happens. */
function Confirm({ text, busy, onYes, onNo, testid }: { text: ReactNode; busy: boolean; onYes: () => void; onNo: () => void; testid: string }) {
  return (
    <div className="imp-confirm" role="alertdialog" aria-label="確認" data-testid={`${testid}-confirm`}>
      <p className="small">{text}</p>
      <div className="imp-actions">
        <button type="button" data-testid={`${testid}-confirm-yes`} disabled={busy} autoFocus onClick={onYes}>{busy ? '處理中…' : '確認'}</button>
        <button type="button" className="link" data-testid={`${testid}-confirm-no`} disabled={busy} onClick={onNo}>取消</button>
      </div>
    </div>
  );
}

function StatusPill({ status }: { status: string }) {
  return <span className={`imp-status imp-status-${status in STATUS_LABEL ? status : 'skipped'}`} data-testid="import-step-status" data-state={status}>
    {STATUS_LABEL[status] ?? '狀態不明'}</span>;
}

function Crumbs({ go, trail }: { go: Go; trail?: string }) {
  return (
    <nav className="imp-crumb muted small" data-testid="crumb">
      <Link to="/projects" go={go}>專案</Link><span className="sep">›</span>
      {trail ? <><Link to="/projects/import" go={go}>匯入既有專案</Link><span className="sep">›</span><span>{trail}</span></> : <span>匯入既有專案</span>}
    </nav>
  );
}

const origin = () => (typeof window !== 'undefined' ? window.location.origin : '');

// ---------------------------------------------------------------- step 1: choose a target
export function TargetPicker({ items, busy, onStart, go }: { items: TargetChoice[]; busy: boolean; onStart: (id: string) => void; go?: Go }) {
  const settings = go ? <Link to="/settings/repos" go={go} testid="import-repo-settings-link">Repo 設定</Link> : <a href="/settings/repos">Repo 設定</a>;
  const state = targetsState(items);
  if (state === 'none') {
    return (
      <p className="muted imp-state" data-testid="import-targets-empty">
        還沒有任何 repo target。請 repo_admin 先到「{settings}」新增 GitLab 連線與 project，並執行「測試連線」通過後再回來。
      </p>
    );
  }
  return (
    <>
      {state === 'none_selectable' && (
        <p className="imp-note" data-testid="import-targets-none-selectable">
          目前沒有可以選的 repo target：每一個都還沒通過測試連線（原因列在下面）。請 repo_admin 到「{settings}」修正並重跑測試連線。
        </p>
      )}
      <table className="table imp-table imp-wrap">
        <thead><tr><th>連線</th><th>GitLab project</th><th>上次測試連線</th><th>狀態</th><th /></tr></thead>
        <tbody>
          {items.map((t) => (
            <tr key={t.id} data-testid="import-target" data-target-id={t.id} data-selectable={t.selectable ? 'true' : 'false'}>
              <td>{t.connection_name}</td>
              <td><code>{t.project_path}</code><div className="muted small">ID {t.gitlab_project_id}</div></td>
              <td className="small">{fmt(t.checked_at)}</td>
              <td className="small" data-testid="import-target-reason">{t.selectable ? '可以匯入' : t.reason ?? '還不能選'}</td>
              <td>
                <button type="button" data-testid="import-target-start" data-target-id={t.id} disabled={!t.selectable || busy}
                  aria-label={`從 ${t.project_path} 開始匯入`} onClick={() => onStart(t.id)}>開始匯入</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

// ---------------------------------------------------------------- step panels
type PanelProps = { imp: ProjectImport; st: ImportStep; v: StepView; reload: () => void; go: Go; me: Me | null };

function RepoPanel({ imp }: PanelProps) {
  const t = imp.repo_target;
  if (!t) return <p className="muted">這筆匯入的 repo target 已經不存在。</p>;
  return (
    <dl className="small" data-testid="import-repo-target">
      <div>連線：{t.connection_name}</div>
      <div>GitLab project：<code>{t.project_path}</code>（ID {t.gitlab_project_id}）</div>
      <div>測試連線：{t.check_ok ? '全部通過' : '還有項目沒通過（第 4 步綁定 repo 前要修好）'}</div>
    </dl>
  );
}

function AssessPanel({ imp, v, reload }: PanelProps) {
  const a = useAction(reload);
  const result = imp.assessment;
  const tool = toolText(result?.items.find((i) => i.name === 'has_test_command'));
  return (
    <div data-testid="import-assess">
      <p className="muted small">唯讀檢查 GitLab 上的 repo（不會改任何分支、MR 或 tag）。不合格的項目不會擋住匯入，但會說明後果。</p>
      {result && (
        <>
          {!result.complete && <p className="banner error" role="alert" data-testid="import-assess-incomplete">上次評估沒有完成：{result.error ?? '原因不明'}。請重新評估。</p>}
          <table className="table imp-table imp-wrap" data-testid="import-assess-items">
            <thead><tr><th>項目</th><th>結果</th><th>說明</th><th>後果</th></tr></thead>
            <tbody>
              {result.items.map((i) => (
                <tr key={i.name} data-testid="import-assess-item" data-name={i.name} data-status={i.status}>
                  <td>{ITEM_LABEL[i.name] ?? i.name}</td>
                  <td className={`imp-item-${i.status}`}>{itemStatusText(i.status)}</td>
                  <td className="small">{i.detail}</td>
                  <td className="small">{i.consequence ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="small" data-testid="import-test-tool" data-tool={tool.tool ?? ''} data-state={tool.state}>
            偵測到的測試工具：{tool.state === 'found' ? <strong>{tool.text}</strong> : tool.text}
          </p>
          {result.first_task_suggestion && <p className="imp-note" data-testid="import-first-task">{result.first_task_suggestion}</p>}
          <p className="muted small">評估時間：{fmt(result.checked_at)}</p>
        </>
      )}
      {v.actions.includes('assess') && (
        <div className="imp-actions">
          <button type="button" data-testid="import-assess-run" disabled={a.busy}
            onClick={() => void a.run(() => post<ProjectImport>(`/imports/${imp.id}/assess`, {}), (r) => {
              const o = assessOutcome(r);
              return o.ok ? { notice: o.text } : { err: o.text };
            })}>
            {a.busy ? '評估中…（讀取 GitLab，可能要幾秒）' : result ? '重新評估' : '評估'}
          </button>
        </div>
      )}
      <Feedback err={a.err} notice={a.notice} testid="import-assess" />
    </div>
  );
}

function BoardPanel({ imp, st, v, reload }: PanelProps) {
  const a = useAction(reload);
  const id = useId();
  const [mode, setMode] = useState<'create' | 'existing'>('create');
  const [name, setName] = useState(() => imp.repo_target?.project_path.split('/').pop() ?? '');
  const [boardId, setBoardId] = useState('');
  const [lists, setLists] = useState<Record<string, string>>(() => Object.fromEntries(LIST_KEYS.map((k) => [k, ''])));
  const [confirm, setConfirm] = useState(false);
  if (st.status === 'done') {
    return (
      <p className="small" data-testid="import-board-done">
        已綁定看板{st.board_id ? <>（Planka 看板 id <code>{st.board_id}</code>）</> : null}，專案已建立。看板建立後不能在這裡更換。
      </p>
    );
  }
  if (!v.actions.includes('create_board')) return null;
  const problem = mode === 'create' ? boardNameProblem(name) : mappingProblem(boardId, lists);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (problem) { a.setErr(problem); return; }
    a.setErr(null);
    setConfirm(true);
  };
  const send = async () => {
    const body = mode === 'create' ? { mode: 'create', name: name.trim() }
      : { mode: 'existing', board_id: boardId.trim(), list_mapping: Object.fromEntries(LIST_KEYS.map((k) => [k, lists[k].trim()])) };
    await a.run(() => put(`/imports/${imp.id}/board`, body), '看板已綁定，專案已建立。');
    setConfirm(false);
  };
  return (
    <form className="imp-form" data-testid="import-board-form" onSubmit={submit} noValidate>
      <div className="imp-choice" role="radiogroup" aria-label="看板">
        <label><input type="radio" name={`${id}-mode`} data-testid="import-board-mode-create" checked={mode === 'create'}
          onChange={() => { setMode('create'); setConfirm(false); }} />建立新看板（六欄範本）</label>
        <label><input type="radio" name={`${id}-mode`} data-testid="import-board-mode-existing" checked={mode === 'existing'}
          onChange={() => { setMode('existing'); setConfirm(false); }} />綁定既有看板</label>
      </div>
      {mode === 'create' ? (
        <label>看板（專案）名稱
          <input data-testid="import-board-name" value={name} maxLength={100} onChange={(e) => { setName(e.target.value); setConfirm(false); }} />
        </label>
      ) : (
        <>
          <p className="muted small" data-testid="import-board-existing-help">
            你要是這個看板在 Planka 上的「編輯者」成員（帳號要已連結 Planka 身分），而且 Command Center 的 Planka service user 要是它的成員。
            從 Planka 看板網址取得看板 id，並把六欄各對應到看板上不同的 list（list id）。
          </p>
          <label>Planka 看板 id
            <input data-testid="import-board-id" inputMode="numeric" value={boardId} onChange={(e) => { setBoardId(e.target.value); setConfirm(false); }} />
          </label>
          <div className="imp-grid">
            {LIST_KEYS.map((k) => (
              <label key={k}>「{COLUMN_LABEL[k]}」欄的 list id
                <input data-testid={`import-board-list-${k}`} inputMode="numeric" value={lists[k]}
                  onChange={(e) => { setLists({ ...lists, [k]: e.target.value }); setConfirm(false); }} />
              </label>
            ))}
          </div>
        </>
      )}
      {!confirm && <div className="imp-actions"><button type="submit" data-testid="import-board-submit" disabled={a.busy}>{mode === 'create' ? '建立看板' : '綁定看板'}</button></div>}
      {confirm && (
        <Confirm testid="import-board" busy={a.busy} onNo={() => setConfirm(false)} onYes={() => void send()}
          text={boardConfirmText(mode, name, boardId)} />
      )}
      <Feedback err={a.err} notice={a.notice} testid="import-board" />
    </form>
  );
}

function RepositoryPanel({ imp, st, v, reload, go }: PanelProps) {
  const a = useAction(reload);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const failed = st.code === 'target_not_checked' ? failedChecks(st.reason) : [];
  /** Another owner may have bound a different repo on the Repository page: read the binding now and say what changes. */
  const ask = async () => {
    setReading(true);
    let cur: RepoBinding | null = null;
    try { cur = imp.project_id ? await api<RepoBinding>(`/projects/${imp.project_id}/repository`) : null; } catch { cur = null; }
    setReading(false);
    setConfirm(repositoryConfirmText(cur, imp.repo_target?.project_path ?? '這個 repo target'));
  };
  const bind = async () => { await a.run(() => put(`/imports/${imp.id}/repository`, {}), 'repo 已綁定。'); setConfirm(null); };
  return (
    <div data-testid="import-repository">
      <p className="small">綁定的 repo：<code>{imp.repo_target?.project_path ?? '—'}</code>（和專案 Repository 頁的綁定相同）。</p>
      {st.code === 'target_not_checked' && (
        <div className="imp-note" data-testid="import-repository-checks">
          {failed.length > 0 ? (
            <>還沒通過的測試連線項目：
              <ul>{failed.map((f) => <li key={f} data-testid="import-repository-failed">{f}</li>)}</ul></>
          ) : <p className="small">這個 repo target 還沒有執行完整的測試連線。</p>}
          <p className="small">請 repo_admin 到「<Link to="/settings/repos" go={go} testid="import-repo-settings-link">Repo 設定</Link>」修正後重跑測試連線，再回來按「綁定 repo」。</p>
        </div>
      )}
      {st.status === 'done' && <p className="small" data-testid="import-repository-done">repo 已綁定到這個專案。</p>}
      {v.actions.includes('bind_repository') && confirm === null && (
        <div className="imp-actions">
          <button type="button" data-testid="import-bind-repo" disabled={a.busy || reading} onClick={() => void ask()}>
            {reading ? '讀取目前的綁定…' : '綁定 repo'}</button>
        </div>
      )}
      {v.actions.includes('bind_repository') && confirm !== null && (
        <Confirm testid="import-repository" busy={a.busy} onNo={() => setConfirm(null)} onYes={() => void bind()} text={confirm} />
      )}
      <Feedback err={a.err} notice={a.notice} testid="import-repository" />
    </div>
  );
}

type GrantRow = { username: string; role: string };
function GrantsPanel({ imp, st, v, reload, go, me }: PanelProps) {
  const a = useAction(reload);
  const listId = useId();
  const [rows, setRows] = useState<GrantRow[]>([{ username: '', role: 'operator' }]);
  const [confirm, setConfirm] = useState(false);
  const [keep, setKeep] = useState(false);
  // Account suggestions (user_admin only: GET /users is theirs): searched by what is typed, 50 per page with 「更多」.
  const search = !!me?.roles.includes('user_admin') && v.actions.includes('add_grants');
  const [q, setQ] = useState('');
  const [typed, setTyped] = useState('');
  useEffect(() => { const t = window.setTimeout(() => setQ(typed.trim()), 300); return () => window.clearTimeout(t); }, [typed]);
  const people = usePoll(() => (search ? api<PeoplePage>(usersQuery(q, 1)) : Promise.resolve({ items: [], next_page: null } as PeoplePage)), 0, [search, q]);
  const [more, setMore] = useState<PeoplePage | null>(null);
  const [moreErr, setMoreErr] = useState(false);
  useEffect(() => { setMore(null); setMoreErr(false); }, [people.data]);
  const suggestions = [...(people.data?.items ?? []), ...(more?.items ?? [])].filter((p) => !p.disabled);
  const nextPage = more ? more.next_page : people.data?.next_page ?? null;
  const loadMore = async () => {
    if (!nextPage) return;
    setMoreErr(false);
    try {
      const page = await api<PeoplePage>(usersQuery(q, nextPage));
      setMore({ items: [...(more?.items ?? []), ...page.items], next_page: page.next_page });
    } catch { setMoreErr(true); }
  };
  const pState = peopleState(people);
  const current = st.grants ?? [];
  const set = (i: number, r: Partial<GrantRow>) => {
    setRows(rows.map((x, j) => (j === i ? { ...x, ...r } : x))); setConfirm(false);
    if (r.username !== undefined) setTyped(r.username);
  };
  const keepStep = async () => { await a.run(() => put(`/imports/${imp.id}/grants`, { grants: [] }), '第 5 步已完成，沒有新增任何人。'); setKeep(false); };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const p = grantProblem(rows, me?.username ?? '');
    if (p) { a.setErr(p); return; }
    a.setErr(null);
    setConfirm(true);
  };
  const send = async () => {
    const grants = rows.map((r) => ({ username: r.username.trim(), role: r.role }));
    const ok = await a.run(() => put(`/imports/${imp.id}/grants`, { grants }), '授權已加入。');
    setConfirm(false);
    if (ok) setRows([{ username: '', role: 'operator' }]);
  };
  return (
    <div data-testid="import-grants">
      <p className="imp-note small" data-testid="import-grants-additive" data-additive={st.additive_only ? 'true' : 'false'}>
        這一步只會新增或修改權限，不會移除任何人；沒有列在這次送出裡的人維持原本的權限（additive_only）。
        {imp.project_id && <>要移除成員請到專案的「<Link to={`/projects/${imp.project_id}/members`} go={go}>成員</Link>」頁。</>}
      </p>
      {current.length > 0 ? (
        <table className="table imp-table" data-testid="import-grants-current">
          <thead><tr><th>帳號</th><th>目前的角色</th></tr></thead>
          <tbody>{current.map((g) => <tr key={g.username} data-testid="import-grant" data-username={g.username} data-role={g.role}><td>{g.username}</td><td>{g.role}</td></tr>)}</tbody>
        </table>
      ) : <p className="muted small">這個專案還沒有任何授權。</p>}
      {v.actions.includes('add_grants') && (
        <form className="imp-form" data-testid="import-grants-form" onSubmit={submit} noValidate>
          {rows.map((r, i) => (
            <div key={i} className="imp-grant-row" data-testid="import-grant-row">
              <label className="small">帳號
                <input data-testid="import-grant-username" list={listId} autoComplete="off" value={r.username} onChange={(e) => set(i, { username: e.target.value })} />
              </label>
              <label className="small">角色
                <select data-testid="import-grant-role" value={r.role} onChange={(e) => set(i, { role: e.target.value })}>
                  {ROLES.map((x) => <option key={x} value={x}>{ROLE_LABEL[x]}</option>)}
                </select>
              </label>
              {rows.length > 1 && <button type="button" className="link" data-testid="import-grant-remove-row" onClick={() => { setRows(rows.filter((_, j) => j !== i)); setConfirm(false); }}>移除這一列</button>}
            </div>
          ))}
          <datalist id={listId}>{suggestions.map((p) => <option key={p.username} value={p.username} />)}</datalist>
          {search && (
            <p className="muted small" data-testid="import-grant-people" data-state={pState} role="status">
              {pState === 'loading' && '載入帳號建議中…'}
              {pState === 'empty' && (q ? `找不到符合「${q}」的帳號；仍可直接輸入帳號。` : '沒有可以建議的帳號；仍可直接輸入帳號。')}
              {pState === 'error' && <>帳號建議載入失敗；仍可直接輸入帳號。<button type="button" className="link" data-testid="import-grant-people-retry" onClick={people.reload}>重試</button></>}
              {pState === 'ok' && `輸入帳號時會列出符合的帳號（目前 ${suggestions.length} 個${q ? `，符合「${q}」` : ''}）。`}
              {pState === 'ok' && nextPage && <button type="button" className="link" data-testid="import-grant-people-more" onClick={() => void loadMore()}>列出更多帳號</button>}
              {moreErr && '（更多帳號載入失敗，請再按一次）'}
            </p>
          )}
          {!confirm && (
            <div className="imp-actions">
              <button type="button" className="link" data-testid="import-grant-add-row" disabled={rows.length >= 50}
                onClick={() => setRows([...rows, { username: '', role: 'operator' }])}>再加一位</button>
              <button type="submit" data-testid="import-grants-submit" disabled={a.busy}>加入授權</button>
            </div>
          )}
          {confirm && (
            <Confirm testid="import-grants" busy={a.busy} onNo={() => setConfirm(false)} onYes={() => void send()}
              text={`將把 ${rows.map((r) => `${r.username.trim()}（${r.role}）`).join('、')} 加入這個專案；已經在專案裡的人會改成這裡選的角色。他們之後就能依角色看到或操作這個專案。`} />
          )}
        </form>
      )}
      {v.actions.includes('keep_grants') && !confirm && (
        keep ? (
          <Confirm testid="import-grants-keep" busy={a.busy} onNo={() => setKeep(false)} onYes={() => void keepStep()}
            text="不加入任何人，直接把第 5 步標成完成；專案目前的成員（上面列出的）維持原本的權限。之後仍可在這裡或專案的「成員」頁加人。" />
        ) : (
          <div className="imp-actions">
            <button type="button" className="link" data-testid="import-grants-keep" disabled={a.busy} onClick={() => setKeep(true)}>不新增，完成這一步</button>
          </div>
        )
      )}
      <Feedback err={a.err} notice={a.notice} testid="import-grants" />
    </div>
  );
}

function AgentTable({ rows, testid, missing }: { rows: (ImportAgent | AgentChoice)[]; testid: string; missing: string[] }) {
  return (
    <table className="table imp-table imp-wrap" data-testid={testid}>
      <thead><tr><th>Agent</th><th>狀態</th><th>能力</th></tr></thead>
      <tbody>
        {rows.map((x) => (
          <tr key={x.id} data-testid={`${testid}-row`} data-agent-id={x.id} data-available={x.available ? 'true' : 'false'}>
            <td>{x.unix_user}</td>
            <td>{AGENT_LABEL[x.state] ?? x.state}{!x.available && <span className="muted small">（不接工）</span>}</td>
            <td>{x.capabilities.map((c) => <span key={c} className={missing.includes(c) && x.available ? 'pill imp-cap-covers' : 'pill'}>{c}</span>)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function AgentsPanel({ imp, st, v, reload }: { imp: AnyImport; st: ImportStep; v: StepView; reload: () => void }) {
  const a = useAction(reload);
  const canAssign = v.actions.includes('assign_agents');
  const all = usePoll(() => (canAssign ? api<{ items: Agent[] }>('/agents') : Promise.resolve({ items: [] as Agent[] })), 0, [canAssign]);
  const [picked, setPicked] = useState<string[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [keep, setKeep] = useState(false);
  const [copied, setCopied] = useState(false);
  const c = agentChoices(st, all.data?.items);
  const keepStep = async () => { await a.run(() => put(`/imports/${imp.id}/agents`, { agent_ids: [] }), '第 6 步已完成，沒有新增 agent。'); setKeep(false); };
  const url = shareUrl(origin(), imp.id);
  const copy = async () => {
    try { await navigator.clipboard.writeText(url); setCopied(true); } catch { setCopied(false); }
  };
  const send = async () => {
    const ok = await a.run(() => put(`/imports/${imp.id}/agents`, { agent_ids: picked }), 'Agent 已指派到這個專案。');
    setConfirm(false);
    if (ok) setPicked([]);
  };
  const names = c.assignable.filter((x) => picked.includes(x.id)).map((x) => x.unix_user);
  return (
    <div data-testid="import-agents">
      <p className="muted small" data-testid="import-agents-additive">這一步只會新增 agent，不會移除已指派的 agent（additive_only）。需要 dev、review、validation 能力各至少一個可接工的 agent。</p>
      {v.actions.includes('share_link') && (
        <div className="imp-note" data-testid="import-agents-need-admin">
          <p><strong>需要 fleet 管理員完成這一步。</strong>其他步驟可以先做。把下面的網址轉給 fleet 管理員，對方打開後就能指派 agent：</p>
          <div className="imp-share">
            <input readOnly value={url} aria-label="轉給 fleet 管理員的網址" data-testid="import-share-url" onFocus={(e) => e.currentTarget.select()} />
            <button type="button" data-testid="import-share-copy" onClick={() => void copy()}>{copied ? '已複製' : '複製網址'}</button>
          </div>
        </div>
      )}
      {c.missing.length > 0 && (
        <p className="small" data-testid="import-agents-missing" data-missing={c.missing.join(',')}>
          缺少的能力：{c.missing.map((m) => <span key={m} className="pill imp-cap-missing">{m}</span>)}
          <span className="muted">（沒有可接工的 agent 具備這些能力，任務會停在那個階段）</span>
        </p>
      )}
      <h3 className="small">已指派</h3>
      {c.assigned.length > 0 ? <AgentTable rows={c.assigned} testid="import-agents-assigned" missing={[]} /> : <p className="muted small" data-testid="import-agents-assigned-empty">還沒有指派任何 agent。</p>}
      {canAssign && (
        <>
          <h3 className="small">可指派</h3>
          {all.error && !all.data ? <Denied error={all.error} />
            : !all.data ? <p className="muted small">載入 agent 清單中…</p>
            : c.assignable.length === 0 ? <p className="muted small" data-testid="import-agents-assignable-empty">沒有其他可以指派的 agent。</p>
            : (
              <fieldset className="imp-form" data-testid="import-agents-assignable">
                <legend className="small">勾選要加入這個專案的 agent</legend>
                {c.assignable.map((x) => (
                  <label key={x.id} className="imp-grant-row" data-testid="import-agent-option" data-agent-id={x.id} data-available={x.available ? 'true' : 'false'}>
                    <input type="checkbox" data-testid="import-agent-check" checked={picked.includes(x.id)}
                      onChange={(e) => { setPicked(e.target.checked ? [...picked, x.id] : picked.filter((p) => p !== x.id)); setConfirm(false); }} />
                    <span>{x.unix_user}</span>
                    <span className="muted small">{AGENT_LABEL[x.state] ?? x.state}{!x.available && '（目前不接工）'}</span>
                    <span>{x.capabilities.map((cap) => <span key={cap} className={x.covers.includes(cap) ? 'pill imp-cap-covers' : 'pill'}>{cap}</span>)}</span>
                    {x.covers.length > 0 && <span className="small imp-cap-covers">補上 {x.covers.join('、')}</span>}
                  </label>
                ))}
              </fieldset>
            )}
          {!confirm && !keep && (
            <div className="imp-actions">
              <button type="button" data-testid="import-agents-submit" disabled={a.busy || picked.length === 0} onClick={() => setConfirm(true)}>指派選取的 agent</button>
              {v.actions.includes('keep_agents') && (
                <button type="button" className="link" data-testid="import-agents-keep" disabled={a.busy} onClick={() => setKeep(true)}>不新增，完成這一步</button>
              )}
            </div>
          )}
          {keep && (
            <Confirm testid="import-agents-keep" busy={a.busy} onNo={() => setKeep(false)} onYes={() => void keepStep()}
              text={`不指派新的 agent，直接把第 6 步標成完成；已指派的 agent 維持不變。${c.missing.length > 0
                ? `目前仍缺少具備 ${c.missing.join('、')} 能力的可接工 agent，任務會停在那個階段，之後可以再回來指派。` : ''}`} />
          )}
          {confirm && (
            <Confirm testid="import-agents" busy={a.busy} onNo={() => setConfirm(false)} onYes={() => void send()}
              text={`將允許 ${names.join('、')} 接這個專案的工作（${imp.view === 'fleet_admin' ? imp.project_name ?? '專案' : '這個專案'}）。之後可以再加，但這裡不會移除。`} />
          )}
        </>
      )}
      {st.hint && <p className="muted small" data-testid="import-agents-hint">{st.hint}</p>}
      <Feedback err={a.err} notice={a.notice} testid="import-agents" />
    </div>
  );
}

function SpecPanel({ imp, st, v, reload, go }: PanelProps) {
  const a = useAction(reload);
  const id = useId();
  const [note, setNote] = useState('');
  const [confirmSelf, setConfirmSelf] = useState(false);
  const state = st.spec_state ?? null;
  const ask = () => void a.run(() => sendSpecAi(note, () => setNote(''), (n) => put(`/imports/${imp.id}/spec`, { mode: 'ai', note: n })),
    '已請求 AI 起草，規劃 agent 領取後會開始。');
  const self = async () => { await a.run(() => put(`/imports/${imp.id}/spec`, { mode: 'self' }), '已選擇自己寫第一份規格。'); setConfirmSelf(false); };
  return (
    <div data-testid="import-spec" data-spec-state={state ?? ''} data-mode={st.mode ?? ''}>
      {st.mode === 'ai' && state && (
        <ol className="imp-spec-states" aria-label="AI 起草進度" data-testid="import-spec-progress">
          {SPEC_STATES.filter((x) => x !== 'failed' || state === 'failed').filter((x) => x !== 'needs_input' || state === 'needs_input').map((x) => (
            <li key={x} data-state={x} data-current={x === state ? 'true' : 'false'} aria-current={x === state ? 'step' : undefined}>{SPEC_STATE_LABEL[x]}</li>
          ))}
        </ol>
      )}
      {st.mode === 'ai' && state === 'needs_input' && st.request_id && v.actions.includes('open_proposal') && (
        <p className="small">規劃 agent 有問題要你回答：<Link to={`/proposals/${st.request_id}`} go={go} testid="import-spec-proposal">到提案頁回答</Link>，回答後它會繼續。</p>
      )}
      {st.status === 'done' && st.mode === 'ai' && (
        <p className="small" data-testid="import-spec-drafted">AI 已起草第一份規格（草稿）。{imp.project_id && <Link to={`/projects/${imp.project_id}/specs`} go={go}>到規格頁查看與核准</Link>}</p>
      )}
      {st.status === 'done' && st.mode === 'self' && (
        <p className="small" data-testid="import-spec-self">你選擇自己寫第一份規格。{imp.project_id && <Link to={`/projects/${imp.project_id}/specs`} go={go}>到規格頁開始寫</Link>}</p>
      )}
      {st.hint && <p className="imp-note small" data-testid="import-spec-hint">{st.hint}</p>}
      {v.actions.includes('spec_ai') && (
        <div className="imp-form">
          <p className="small">選一種寫法：「請 AI 起草」會請規劃 agent 起草這個專案的現況與下一步（完成後是草稿，要 owner 核准）；「我自己寫」則直接完成這一步，之後到規格頁撰寫。</p>
          <label htmlFor={`${id}-note`}>給 AI 的補充說明（選填，最多 2000 字）</label>
          <textarea id={`${id}-note`} data-testid="import-spec-note" rows={3} maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} />
          {!confirmSelf && (
            <div className="imp-actions">
              <button type="button" data-testid="import-spec-ai" disabled={a.busy} onClick={ask}>{state === 'failed' ? '再請 AI 起草一次' : '請 AI 起草'}</button>
              <button type="button" data-testid="import-spec-self" disabled={a.busy} onClick={() => setConfirmSelf(true)}>{state === 'failed' ? '改成我自己寫' : '我自己寫'}</button>
            </div>
          )}
          {confirmSelf && (
            <Confirm testid="import-spec-self" busy={a.busy} onNo={() => setConfirmSelf(false)} onYes={() => void self()}
              text="選「我自己寫」後這一步就完成了，系統不會再請 AI 起草；之後到專案的規格頁撰寫第一份規格。" />
          )}
        </div>
      )}
      <Feedback err={a.err} notice={a.notice} testid="import-spec" />
    </div>
  );
}

// ---------------------------------------------------------------- the wizard
function StepBody(props: PanelProps) {
  switch (props.st.key) {
    case 'repo': return <RepoPanel {...props} />;
    case 'assess': return <AssessPanel {...props} />;
    case 'board': return <BoardPanel {...props} />;
    case 'repository': return <RepositoryPanel {...props} />;
    case 'grants': return <GrantsPanel {...props} />;
    case 'agents': return <AgentsPanel imp={props.imp} st={props.st} v={props.v} reload={props.reload} />;
    case 'spec': return <SpecPanel {...props} />;
    default: return null;
  }
}

function StepItem({ st, v, open, onToggle, children }: { st: ImportStep; v: StepView; open: boolean; onToggle: () => void; children: ReactNode }) {
  const bodyId = `import-step-body-${st.step}`;
  return (
    <li className="imp-step" data-testid={`import-step-${st.step}`} data-status={st.status} data-open={open ? 'true' : 'false'} data-key={st.key} data-code={st.code ?? ''}>
      <button type="button" className="imp-step-head" aria-expanded={open} aria-controls={bodyId} data-testid={`import-step-${st.step}-toggle`} onClick={onToggle}>
        <span className="imp-step-n" aria-hidden="true">{st.step}</span>
        <span className="imp-step-label">第 {st.step} 步　{v.label}</span>
        {!open && v.reason && <span className="imp-step-reason muted small">{v.reason}</span>}
        <StatusPill status={st.status} />
      </button>
      {open && (
        <div className="imp-step-body" id={bodyId}>
          {v.codeText && <p className="imp-code small" data-testid="import-step-code">{v.codeText}</p>}
          {v.reason && <p className="muted small" data-testid="import-step-reason">{v.reason}</p>}
          {children}
        </div>
      )}
    </li>
  );
}

/** The import as the Engine sent it: the seven steps (or only step 6 for `view: "fleet_admin"`), or the finished page. */
export function ImportView({ imp, me, reload, go, meError = false }: { imp: AnyImport; me: Me | null; reload: () => void; go: Go;
  meError?: boolean }) {
  const roles = me?.roles ?? [];
  const owner = imp.view === 'full' ? ownerState(imp, me) : 'n/a';
  const ctx: StepCtx = { canEdit: imp.view === 'full' && imp.can_edit, fleetAdmin: roles.includes('fleet_admin'), owner: owner === 'yes' || owner === 'n/a' };
  const target = openStepOf(imp);
  const [open, setOpen] = useState<number | null>(target);
  useEffect(() => { setOpen(target); }, [target]);
  const [flash, setFlash] = useState<string | null>(null);
  const toggle = (n: number) => setOpen(open === n ? null : n);
  const notes = (
    <>
      {meError && (
        <div className="banner error" role="alert" data-testid="import-me-error">
          無法確認你的帳號身分（帳號資訊載入失敗），需要身分判斷的操作暫時隱藏。請重新整理頁面再試。
        </div>
      )}
      {flash && (
        <div className="banner error" role="alert" data-testid="import-flash">
          {flash}
          <button type="button" className="link" data-testid="import-flash-close" onClick={() => setFlash(null)}>知道了</button>
        </div>
      )}
    </>
  );

  if (imp.view === 'fleet_admin') {
    const st = imp.steps[0];
    return (
      <Flash.Provider value={setFlash}>
      <section className="imp-page" data-testid="import-page" data-view="fleet_admin" data-import-id={imp.id}>
        <Crumbs go={go} trail={imp.project_name ?? '匯入'} />
        <h1>指派 agent：<span data-testid="import-project-name">{imp.project_name ?? '（專案尚未建立）'}</span></h1>
        <p className="muted small">這筆匯入由別人進行，你只需要完成第 6 步（指派可接這個專案的 agent）。</p>
        {notes}
        <ol className="imp-steps">
          {st && (() => {
            const v = stepView(st, ctx);
            return (
              <StepItem st={st} v={v} open={open === st.step} onToggle={() => toggle(st.step)}>
                <AgentsPanel imp={imp} st={st} v={v} reload={reload} />
              </StepItem>
            );
          })()}
        </ol>
      </section>
      </Flash.Provider>
    );
  }

  const done = imp.steps.filter((x) => x.status === 'done').length;
  const title = imp.repo_target?.project_path ?? '匯入';
  return (
    <Flash.Provider value={setFlash}>
    <section className="imp-page" data-testid="import-page" data-view="full" data-import-id={imp.id} data-complete={imp.complete ? 'true' : 'false'}>
      <Crumbs go={go} trail={title} />
      <h1>匯入既有專案：<code>{title}</code></h1>
      <p className="muted small" data-testid="import-progress" data-done={done}>
        由 {imp.created_by ?? '—'} 於 {fmt(imp.created_at)} 開始・七步已完成 {done} 步・最後更新 {fmt(imp.updated_at)}
      </p>
      {!imp.can_edit && <p className="imp-note small" data-testid="import-readonly">只有開始這筆匯入的人（而且仍有 project_creator 或 repo_admin 角色）能執行步驟；你可以查看進度。</p>}
      {imp.can_edit && owner === 'no' && (
        <p className="imp-note small" data-testid="import-not-owner">
          你目前不是這個專案的 owner（可能被其他 owner 調整過權限），第 4 步綁 repo、第 5 步授權、第 7 步第一份規格只能查看。
          需要繼續時，請專案的 owner 把你設回 owner，或由 owner 到專案頁完成這些設定。
        </p>
      )}
      {notes}
      {imp.complete && imp.project_id && (
        <div className="card" data-testid="import-complete">
          <h2>匯入完成</h2>
          <ul className="imp-check">
            {imp.steps.map((x) => <li key={x.step} data-testid="import-complete-item" data-key={x.key}>第 {x.step} 步　{STEP_LABEL[x.key] ?? x.key}</li>)}
          </ul>
          <div className="imp-actions">
            <a href={doneLinks(imp.project_id).specs} data-testid="import-open-specs" onClick={(e) => { e.preventDefault(); go(doneLinks(imp.project_id!).specs); }}>開啟專案的規格頁</a>
            <a href={doneLinks(imp.project_id).tasks} data-testid="import-open-tasks" onClick={(e) => { e.preventDefault(); go(doneLinks(imp.project_id!).tasks); }}>開啟專案的任務頁</a>
          </div>
        </div>
      )}
      <ol className="imp-steps" aria-label="匯入步驟">
        {imp.steps.map((st) => {
          const v = stepView(st, ctx);
          return (
            <StepItem key={st.step} st={st} v={v} open={open === st.step} onToggle={() => toggle(st.step)}>
              <StepBody imp={imp} st={st} v={v} reload={reload} go={go} me={me} />
            </StepItem>
          );
        })}
      </ol>
    </section>
    </Flash.Provider>
  );
}

// ---------------------------------------------------------------- pages
function ImportRow({ x, go }: { x: ProjectImport; go: Go }) {
  const done = x.steps.filter((s) => s.status === 'done').length;
  const next = x.steps.find((s) => s.step === x.next_step);
  return (
    <tr data-testid="import-row" data-import-id={x.id} data-complete={x.complete ? 'true' : 'false'}>
      <td><code>{x.repo_target?.project_path ?? '—'}</code><div className="muted small">{x.repo_target?.connection_name ?? ''}</div></td>
      <td>{x.created_by ?? '—'}</td>
      <td className="small">{fmt(x.created_at)}</td>
      <td className="small">{x.complete ? '已完成' : `${done}／7・下一步：第 ${x.next_step} 步 ${next ? STEP_LABEL[next.key] ?? next.key : ''}`}</td>
      <td><Link to={`/projects/import/${x.id}`} go={go} testid="import-row-open">{x.complete ? '查看' : '繼續'}</Link></td>
    </tr>
  );
}

function ImportTable({ items, go, testid, empty }: { items: ProjectImport[]; go: Go; testid: string; empty: string }) {
  if (items.length === 0) return <p className="muted small" data-testid={`${testid}-empty`}>{empty}</p>;
  return (
    <table className="table imp-table imp-wrap" data-testid={testid}>
      <thead><tr><th>GitLab project</th><th>開始的人</th><th>開始時間</th><th>進度</th><th /></tr></thead>
      <tbody>{items.map((x) => <ImportRow key={x.id} x={x} go={go} />)}</tbody>
    </table>
  );
}

function ImportList({ go, me }: { go: Go; me: Me }) {
  const first = usePoll(() => api<ImportPageData>('/imports'), 0, []);
  const targets = usePoll(() => api<{ items: TargetChoice[] }>('/imports/targets'), 0, []);
  const [more, setMore] = useState<{ items: ProjectImport[]; cursor: string | null } | null>(null);
  const [moreErr, setMoreErr] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [starting, setStarting] = useState(false);
  const [startErr, setStartErr] = useState<string | null>(null);
  const [startNote, setStartNote] = useState<string | null>(null);
  const starter = useRef<ReturnType<typeof createStarter> | null>(null);
  useEffect(() => {
    const s = createStarter((target, key) => post<ProjectImport>('/imports', { repo_target_id: target }, key));
    starter.current = s;
    return () => s.cancel();   // left the page: a late answer must not navigate
  }, []);
  useEffect(() => { setMore(null); }, [first.data]);
  const items = [...(first.data?.items ?? []), ...(more?.items ?? [])].filter((x, i, all) => all.findIndex((y) => y.id === x.id) === i);
  const cursor = more ? more.cursor : first.data?.next_cursor ?? null;
  const loadMore = async () => {
    if (!cursor) return;
    setLoadingMore(true); setMoreErr(null);
    try {
      const page = await api<ImportPageData>(`/imports?cursor=${encodeURIComponent(cursor)}`);
      setMore({ items: [...(more?.items ?? []), ...page.items], cursor: page.next_cursor });
    } catch (e) { setMoreErr(errorText(e)); }
    setLoadingMore(false);
  };
  const start = async (id: string) => {
    const s = starter.current;
    if (!s) return;
    setStarting(true); setStartErr(null); setStartNote(null);
    const o = await s.start(id);
    if (o.kind === 'gone') return;
    setStarting(false);
    if (o.kind === 'ok') { go(`/projects/import/${o.id}`); return; }
    if (o.kind === 'unknown') { setStartNote(o.text); first.reload(); } else setStartErr(o.text);
    targets.reload();
  };
  return (
    <section className="imp-page" data-testid="import-list-page" data-user={me.username}>
      <Crumbs go={go} />
      <h1>匯入既有專案</h1>
      <p className="muted small">把已經在 GitLab 上的 repo 搬進 Command Center：選 repo、評估、建看板、綁 repo、授權、指派 agent、第一份規格，共七步。每一步都可以重跑，中途離開可以接續。精靈不會在 GitLab 上建立 project 或推程式碼。</p>
      <article className="card" data-testid="import-start">
        <h2>開始匯入</h2>
        <p className="muted small">從已登記、測試連線已連上的 repo target 選一個。</p>
        {targets.error && !targets.data ? ([403, 404].includes(targets.error.status) ? <Denied error={targets.error} /> : <Banner text={errorText(targets.error)} />)
          : !targets.data ? <p className="muted imp-state" data-testid="import-targets-loading">載入中…</p>
          : <TargetPicker items={targets.data.items} busy={starting} onStart={(id) => void start(id)} go={go} />}
        {startErr && <div className="banner error" role="alert" data-testid="import-start-error">{startErr}</div>}
        {startNote && <p className="imp-note" role="status" data-testid="import-start-pending">{startNote}</p>}
      </article>
      <article className="card" data-testid="import-list">
        <h2>進行中</h2>
        {first.error && !first.data ? <Banner text={errorText(first.error)} />
          : !first.data ? <p className="muted imp-state" data-testid="import-list-loading">載入中…</p>
          : <ImportTable items={items.filter((x) => !x.complete)} go={go} testid="import-list-active" empty="沒有進行中的匯入。" />}
        <h2 style={{ marginTop: 16 }}>已完成</h2>
        {first.data && <ImportTable items={items.filter((x) => x.complete)} go={go} testid="import-list-done" empty="還沒有完成的匯入。" />}
        {cursor && (
          <div className="imp-actions">
            <button type="button" data-testid="import-list-more" disabled={loadingMore} onClick={() => void loadMore()}>{loadingMore ? '載入中…' : '載入更多'}</button>
          </div>
        )}
        {moreErr && <div className="banner error" role="alert">{moreErr}</div>}
      </article>
    </section>
  );
}

/** The import, re-read by one `createPoller` (5 s while step 7 drafts, 15 s otherwise). */
function useImportPoll(importId: string): { data?: AnyImport; error?: ApiError; reload: () => void } {
  const [state, setState] = useState<{ data?: AnyImport; error?: ApiError }>({});
  const poller = useRef<{ reload: () => void } | null>(null);
  useEffect(() => {
    setState({});
    const p = createPoller<AnyImport>({
      fetch: () => api<AnyImport>(`/imports/${importId}`), interval: pollInterval,
      onData: (data) => setState({ data }),
      onError: (error) => {
        const clear = [401, 403, 404].includes(error.status);
        setState((s) => ({ data: clear ? undefined : s.data, error }));
        if (error.status === 401) window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname)}`);
      },
      timers: { set: (fn, ms) => window.setTimeout(fn, ms), clear: (id) => window.clearTimeout(id) },
    });
    poller.current = p;
    p.start();
    return () => { p.stop(); if (poller.current === p) poller.current = null; };
  }, [importId]);
  const reload = useCallback(() => poller.current?.reload(), []);
  return { ...state, reload };
}

function ImportDetail({ importId, go, me, meError }: { importId: string; go: Go; me: Me | null; meError: boolean }) {
  const { data, error, reload } = useImportPoll(importId);
  if (error && !data) {
    if (error.status === 403 || error.status === 404) return <section className="imp-page" data-testid="import-denied"><Crumbs go={go} trail="匯入" /><Denied error={error} /></section>;
    return <section className="imp-page"><Crumbs go={go} trail="匯入" /><Banner text={errorText(error)} /></section>;
  }
  if (!data) return <section className="imp-page"><Crumbs go={go} trail="匯入" /><p className="muted imp-state" data-testid="import-loading">載入中…</p></section>;
  return (
    <>
      {error && <div data-testid="import-poll-warning"><Denied error={error} /></div>}
      <ImportView imp={data} me={me} reload={reload} go={go} meError={meError} />
    </>
  );
}

/** `/projects/import` (list and start) and `/projects/import/:id` (the seven steps). */
export function ImportPage({ importId, go }: { importId: string | null; go: (p: string) => void }) {
  const me = usePoll(() => api<Me>('/me'), 0, []);
  if (importId) return <ImportDetail importId={importId} go={go} me={me.data ?? null} meError={!!me.error && !me.data} />;
  if (me.error && !me.data) return <section className="imp-page"><Crumbs go={go} /><Denied error={me.error} /></section>;
  if (!me.data) return <section className="imp-page"><Crumbs go={go} /><p className="muted imp-state" data-testid="import-loading">載入中…</p></section>;
  if (!canImport(me.data.roles)) {
    return (
      <section className="imp-page" data-testid="import-denied">
        <Crumbs go={go} />
        <Denied error={new ApiError(403, 'forbidden', 'forbidden')} />
        <p className="muted small">匯入既有專案需要 project_creator 或 repo_admin 角色，請洽使用者管理員。</p>
      </section>
    );
  }
  return <ImportList go={go} me={me.data} />;
}
