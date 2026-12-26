// W5 (ADR-0024 匯入既有專案精靈): the parts of web/src/p2-import.tsx that need no browser and no Engine. Pure functions are
// called directly; presentational parts are rendered to static markup (react-dom/server). The full flows are
// tests/e2e/ui/I7-*.spec.ts (run by the integrator). Test names carry the ticket item (W5-<n>) and the ADR case (I7-00x).
import { expect, test } from '@playwright/test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiError } from '../../web/src/api';
// The root tsconfig has no `jsx` option, so it cannot read a .tsx module (TS6142); web/src itself is type-checked by
// `npx tsc -p web`. The import is therefore untyped here and the shapes are declared locally.
// @ts-ignore TS6142
import { agentChoices, boardNameProblem, canImport, CODE_TEXT, codeText, doneLinks, errorText, failedChecks, grantProblem, ImportView, ITEM_LABEL, itemStatusText, mappingProblem, openStepOf, reloadAfter, shareUrl, specInProgress, SPEC_STATE_LABEL, STATUS_LABEL, STEP_LABEL, stepView, TargetPicker, targetsState } from '../../web/src/p2-import';

type Step = Record<string, unknown> & { step: number; key: string; status: string; reason: string | null; code: string | null };
type View = { key: string; n: number; label: string; status: string; statusLabel: string; codeText: string | null; reason: string | null; actions: string[] };
type Ctx = { canEdit: boolean; fleetAdmin: boolean };

const I = '11111111-1111-4111-8111-111111111111';
const P = '22222222-2222-4222-8222-222222222222';
const A1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const A2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const A3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const editor: Ctx = { canEdit: true, fleetAdmin: false };
const admin: Ctx = { canEdit: true, fleetAdmin: true };
const watcher: Ctx = { canEdit: false, fleetAdmin: false };
const s = (step: number, key: string, status: string, extra: Record<string, unknown> = {}): Step =>
  ({ step, key, status, reason: status === 'done' ? null : '原因', code: null, ...extra });
const view = (st: Step, ctx: Ctx = editor): View => stepView(st, ctx);
const err = (status: number, code: string, message = 'x', details?: Record<string, unknown>) => new ApiError(status, code, message, details);

const fresh = (): Step[] => [
  s(1, 'repo', 'done'), s(2, 'assess', 'todo', { reason: '尚未評估' }), s(3, 'board', 'todo', { reason: '尚未建立或選擇看板' }),
  s(4, 'repository', 'blocked', { reason: '先完成第 3 步：建看板', code: 'needs_board' }),
  s(5, 'grants', 'blocked', { reason: '先完成第 3 步：建看板', code: 'needs_board', additive_only: true }),
  s(6, 'agents', 'blocked', { reason: '先完成第 3 步：建看板', code: 'needs_board', assigned_agents: [], available_agents: [], missing_capabilities: ['dev', 'review', 'validation'], hint: null, additive_only: true }),
  s(7, 'spec', 'blocked', { reason: '先完成第 3 步：建看板', code: 'needs_board', mode: null, request_id: null, spec_state: null, revision_id: null, plan_agent_available: true, hint: null }),
];
const imp = (over: Record<string, unknown> = {}) => ({
  id: I, view: 'full', created_by: 'alice', created_at: '2026-12-26T01:00:00Z', updated_at: '2026-12-26T01:00:00Z', project_id: null,
  repo_target: { id: A3, connection_name: 'sandbox', project_path: 'cc-sandbox/app2', gitlab_project_id: 7, check_ok: true, selectable: true },
  assessment: null, steps: fresh(), complete: false, next_step: 2, can_edit: true, ...over,
});
const me = (roles: string[]) => ({ username: 'alice', roles });
const noop = () => undefined;

// ---------------------------------------------------------------- labels and the code table
test('W5-2 步驟名稱與四種狀態的中文：待辦／完成／受阻／略過', () => {
  expect(['repo', 'assess', 'board', 'repository', 'grants', 'agents', 'spec'].map((k) => STEP_LABEL[k]))
    .toEqual(['選 repo', '評估', '看板', 'Repository', '授權', 'Agent', '第一份規格']);
  expect(STATUS_LABEL).toEqual({ todo: '待辦', done: '完成', blocked: '受阻', skipped: '略過' });
});

test('W5-6 code → 中文說明：後端會送的每個 code 都有對照，未知的 code 不會顯示原值', () => {
  for (const c of ['needs_board', 'needs_fleet_admin', 'binding_locked', 'target_not_checked', 'spec_requested', 'spec_planning',
    'spec_needs_input', 'spec_failed']) {
    expect(CODE_TEXT[c], c).toBeTruthy();
    expect(codeText(c)).toBe(CODE_TEXT[c]);
    expect(codeText(c), `${c} is Chinese`).toMatch(/[一-鿿]/);
  }
  expect(codeText('needs_board')).toContain('看板');
  expect(codeText('needs_fleet_admin')).toContain('fleet 管理員');
  expect(codeText('target_not_checked')).toContain('測試連線');
  expect(codeText('binding_locked')).toContain('開工');
  expect(codeText(null)).toBeNull();
  expect(codeText('something_new')).toBe('受阻（原因代碼未知，請重新整理或聯絡管理員）');
});

test('W5-3 評估項目與結果的中文', () => {
  expect(['has_main', 'main_protected', 'has_ci', 'has_test_command', 'repo_size', 'open_mrs'].map((k) => ITEM_LABEL[k]))
    .toEqual(['有 main 分支', 'main 受保護', '有 CI 設定', '有測試指令', 'repo 大小', '未合併的 MR']);
  expect(['pass', 'fail', 'warn', 'unknown'].map(itemStatusText)).toEqual(['通過', '不合格', '注意', '無法評估']);
  expect(SPEC_STATE_LABEL).toEqual({ requested: '已請求', planning: '規劃中', needs_input: '等待回答', failed: '失敗', drafted: '完成' });
});

// ---------------------------------------------------------------- error texts
test('W5-6 錯誤一律是人看得懂的中文：每個 409 code 說明原因與處理方式', () => {
  expect(errorText(err(409, 'assessment_superseded'))).toContain('已重新讀取');
  expect(errorText(err(409, 'target_changed'))).toContain('請再評估一次');
  expect(errorText(err(409, 'target_not_checked'))).toContain('Repo 設定');
  const na = errorText(err(409, 'board_not_available'));
  expect(na).toContain('編輯者');
  expect(na).toContain('service user');
  expect(errorText(err(409, 'board_already_bound'))).toContain('已經是另一個專案');
  expect(errorText(err(409, 'import_has_board'))).toContain('已經有看板');
  expect(errorText(err(409, 'needs_board'))).toContain('第 3 步');
  expect(errorText(err(409, 'binding_locked'))).toContain('開工');
  expect(errorText(err(409, 'spec_draft_in_progress'))).toContain('正在起草');
  expect(errorText(err(403, 'forbidden', 'x', { code: 'needs_fleet_admin' }))).toContain('fleet 管理員');
  expect(errorText(err(403, 'forbidden'))).toBe('你沒有權限執行這個動作。');
  expect(errorText(err(404, 'not_found'))).toBe('找不到這筆匯入，或你沒有權限。');
  expect(errorText(err(0, 'offline'))).toBe('Engine 目前無法連線，請稍後再試。');
  expect(errorText(err(409, 'unknown_new_code', 'raw english'))).toBe('操作和目前的狀態衝突，已重新讀取，請再試一次。');
  expect(errorText(err(500, 'internal', 'Traceback'))).toBe('伺服器發生錯誤，請稍後再試。');
});

test('W5-6 400 的錯誤依欄位說明，不顯示英文原文', () => {
  expect(errorText(err(400, 'validation_failed', 'unknown or disabled user', { field: 'grants', username: 'bob' })))
    .toBe('找不到帳號「bob」，或這個帳號已停用。');
  expect(errorText(err(400, 'validation_failed', 'you cannot change your own grant here', { field: 'grants', username: 'alice' })))
    .toBe('不能在這裡改自己的權限。');
  expect(errorText(err(400, 'validation_failed', 'a person is listed twice', { field: 'grants', username: 'bob' })))
    .toBe('「bob」重複列了兩次。');
  expect(errorText(err(400, 'validation_failed', 'name must be 1-100 characters', { field: 'name' }))).toBe('看板名稱要 1–100 個字。');
  expect(errorText(err(400, 'validation_failed', 'list_mapping refers to lists outside the board', { field: 'list_mapping' })))
    .toBe('六個欄位都要對應到這個看板上各自不同的 list（填 Planka 的 list id）。');
  expect(errorText(err(400, 'validation_failed', 'board_id must be a Planka board id', { field: 'board_id' }))).toBe('看板 id 要是 Planka 的數字 id。');
  expect(errorText(err(400, 'validation_failed', 'unknown agent', { field: 'agent_ids' }))).toBe('有 agent 已不存在，請重新整理後再選。');
  expect(errorText(err(400, 'validation_failed', 'note must be at most 2000 characters', { field: 'note' }))).toBe('補充說明最多 2000 個字。');
  expect(errorText(err(400, 'validation_failed', 'weird', {}))).toBe('輸入有誤，請檢查後再送出。');
});

test('W5-3 409 assessment_superseded／target_changed 與其他衝突要重新讀取；輸入錯誤不用', () => {
  expect(reloadAfter(err(409, 'assessment_superseded'))).toBe(true);
  expect(reloadAfter(err(409, 'target_changed'))).toBe(true);
  expect(reloadAfter(err(409, 'board_already_bound'))).toBe(true);
  expect(reloadAfter(err(403, 'forbidden'))).toBe(true);
  expect(reloadAfter(err(400, 'validation_failed'))).toBe(false);
  expect(reloadAfter(err(0, 'offline'))).toBe(false);
});

// ---------------------------------------------------------------- who may open the wizard, step 1
test('W5-1 I7-004 只有 project_creator 或 repo_admin 能開精靈', () => {
  expect(canImport(['project_creator'])).toBe(true);
  expect(canImport(['repo_admin'])).toBe(true);
  expect(canImport(['fleet_admin'])).toBe(false);
  expect(canImport(['user_admin'])).toBe(false);
  expect(canImport([])).toBe(false);
});

test('W5-1 I7-003 repo target：沒有任何 target、全部不能選、有可選的', () => {
  const t = (selectable: boolean) => ({ id: A1, connection_name: 'sandbox', project_path: 'g/p', gitlab_project_id: 1, selectable,
    reason: selectable ? null : '這個 repo target 還沒有執行測試連線', checked_at: null });
  expect(targetsState([])).toBe('none');
  expect(targetsState([t(false)])).toBe('none_selectable');
  expect(targetsState([t(false), t(true)])).toBe('ok');
});

test('W5-1 I7-003 不能選的 target 顯示原因而且不能選；沒有 target 時說明要先到「Repo 設定」新增並檢查', () => {
  const items = [
    { id: A1, connection_name: 'sandbox', project_path: 'g/ok', gitlab_project_id: 1, selectable: true, reason: null, checked_at: '2026-12-26T01:00:00Z' },
    { id: A2, connection_name: 'sandbox', project_path: 'g/bad', gitlab_project_id: 2, selectable: false, reason: '測試連線沒有通過（token）', checked_at: null },
  ];
  const html = renderToStaticMarkup(createElement(TargetPicker, { items, busy: false, onStart: noop }));
  expect(html).toContain('測試連線沒有通過（token）');
  expect(html).toMatch(/data-testid="import-target-start"[^>]*data-target-id="[^"]*"|data-target-id="[^"]*"[^>]*data-testid="import-target-start"/);
  const row = (id: string) => html.split('<tr').find((r) => r.includes(`data-target-id="${id}"`)) ?? '';
  expect(row(A2)).toMatch(/<button[^>]*disabled/);
  expect(row(A1)).not.toMatch(/<button[^>]*disabled/);
  const none = renderToStaticMarkup(createElement(TargetPicker, { items: [], busy: false, onStart: noop }));
  expect(none).toContain('Repo 設定');
  expect(none).toContain('測試連線');
  expect(none).toContain('data-testid="import-targets-empty"');
});

// ---------------------------------------------------------------- step object -> state and actions
test('W5-6 剛開始的匯入：只有第 1 步完成；第 2、3 步可以做；第 4–7 步受阻要先建看板', () => {
  const v = fresh().map((x) => view(x));
  expect(v.map((x) => x.status)).toEqual(['done', 'todo', 'todo', 'blocked', 'blocked', 'blocked', 'blocked']);
  expect(v.map((x) => x.statusLabel)).toEqual(['完成', '待辦', '待辦', '受阻', '受阻', '受阻', '受阻']);
  expect(v[0].actions).toEqual([]);
  expect(v[1].actions).toEqual(['assess']);
  expect(v[2].actions).toEqual(['create_board', 'bind_board']);
  for (const x of v.slice(3)) {
    expect(x.actions, x.key).toEqual([]);
    expect(x.codeText).toBe(CODE_TEXT.needs_board);
  }
});

test('W5-6 不是發起人（或已失去資格）的人看得到狀態但沒有任何操作；第 6 步照 fleet 身分', () => {
  const st = fresh();
  st[2] = s(3, 'board', 'done', { project_id: P, board_id: '9' });
  st[3] = s(4, 'repository', 'todo', { reason: '尚未綁定這個 repo' });
  st[4] = s(5, 'grants', 'todo', { additive_only: true });
  st[6] = s(7, 'spec', 'todo', { mode: null, spec_state: null, plan_agent_available: true });
  for (const x of st.filter((y) => y.key !== 'agents')) expect(view(x, watcher).actions, x.key).toEqual([]);
});

test('W5-3 評估：完成後還可以重新評估', () => {
  expect(view(s(2, 'assess', 'done', { first_task_suggestion: null })).actions).toEqual(['assess']);
  expect(view(s(2, 'assess', 'todo', { reason: '上次評估沒有完成：連不到 GitLab；請重跑' })).actions).toEqual(['assess']);
});

test('W5-3 看板：完成後不能再建或換看板', () => {
  expect(view(s(3, 'board', 'done', { project_id: P, board_id: '9' })).actions).toEqual([]);
});

test('W5-3 Repository：可綁定；target_not_checked 要去 Repo 設定（修好後可再試）；binding_locked 沒有操作', () => {
  expect(view(s(4, 'repository', 'todo')).actions).toEqual(['bind_repository']);
  const tnc = view(s(4, 'repository', 'blocked', { code: 'target_not_checked', reason: '綁定 repo 需要測試連線全部通過，目前沒通過：main_protected、ci。請 repo_admin 修正後到 Repo 設定重跑測試連線' }));
  expect(tnc.actions).toEqual(['open_repo_settings', 'bind_repository']);
  expect(tnc.codeText).toBe(CODE_TEXT.target_not_checked);
  expect(view(s(4, 'repository', 'blocked', { code: 'binding_locked' })).actions).toEqual([]);
  expect(view(s(4, 'repository', 'done')).actions).toEqual([]);
});

test('W5-3 Repository：從原因列出還沒通過的檢查項目（中文名稱）', () => {
  expect(failedChecks('綁定 repo 需要測試連線全部通過，目前沒通過：main_protected、ci。請 repo_admin 修正後到 Repo 設定重跑測試連線'))
    .toEqual(['main 保護', 'CI 設定']);
  expect(failedChecks('綁定 repo 需要測試連線全部通過，目前沒通過：permission、webhook、new_item。請 …')).toEqual(['Broker 權限', 'Webhook', 'new_item']);
  expect(failedChecks('綁定 repo 需要先執行測試連線。請 repo_admin 修正後到 Repo 設定重跑測試連線')).toEqual([]);
  expect(failedChecks(null)).toEqual([]);
});

test('W5-3 授權：只增不減，完成後仍可再加人', () => {
  expect(view(s(5, 'grants', 'todo', { additive_only: true })).actions).toEqual(['add_grants']);
  expect(view(s(5, 'grants', 'done', { additive_only: true })).actions).toEqual(['add_grants']);
});

test('W5-3 I7-004 Agent：fleet_admin 才能指派；其他人只拿到轉給管理員的網址', () => {
  const blocked = s(6, 'agents', 'blocked', { code: 'needs_fleet_admin', reason: '請管理員完成（需要 fleet_admin）', assigned_agents: [], available_agents: [], missing_capabilities: ['dev'] });
  expect(view(blocked, editor).actions).toEqual(['share_link']);
  expect(view(blocked, watcher).actions).toEqual(['share_link']);
  expect(view(blocked, editor).codeText).toBe('需要 fleet 管理員完成這一步');
  const todo = s(6, 'agents', 'todo', { assigned_agents: [], available_agents: [], missing_capabilities: ['dev'] });
  expect(view(todo, admin).actions).toEqual(['assign_agents']);
  expect(view(todo, { canEdit: false, fleetAdmin: true }).actions, 'a fleet_admin who did not start it may still do step 6').toEqual(['assign_agents']);
  expect(view(s(6, 'agents', 'done', { assigned_agents: [] }), admin).actions, 'additive: more can be added later').toEqual(['assign_agents']);
  expect(view(s(6, 'agents', 'done', { assigned_agents: [] }), editor).actions).toEqual([]);
  expect(view(s(6, 'agents', 'blocked', { code: 'needs_board' }), admin).actions).toEqual([]);
});

test('W5-3 第一份規格：還沒選 → 兩種寫法；起草中不能操作；失敗可再請一次或改自己寫；完成沒有操作', () => {
  const spec = (status: string, extra: Record<string, unknown>) => view(s(7, 'spec', status, extra));
  expect(spec('todo', { mode: null, spec_state: null }).actions).toEqual(['spec_ai', 'spec_self']);
  expect(spec('todo', { mode: 'ai', spec_state: 'requested', code: 'spec_requested' }).actions).toEqual([]);
  expect(spec('todo', { mode: 'ai', spec_state: 'planning', code: 'spec_planning' }).actions).toEqual([]);
  expect(spec('todo', { mode: 'ai', spec_state: 'needs_input', code: 'spec_needs_input', request_id: A1 }).actions).toEqual(['open_proposal']);
  expect(spec('todo', { mode: 'ai', spec_state: 'failed', code: 'spec_failed' }).actions).toEqual(['spec_ai', 'spec_self']);
  expect(spec('done', { mode: 'ai', spec_state: 'drafted', revision_id: A2 }).actions).toEqual([]);
  expect(spec('done', { mode: 'self' }).actions).toEqual([]);
  expect(spec('todo', { mode: 'ai', spec_state: 'planning', code: 'spec_planning' }).codeText).toBe(CODE_TEXT.spec_planning);
});

test('W5-3 第一份規格：AI 起草進行中才需要自動更新', () => {
  expect(specInProgress(s(7, 'spec', 'todo', { spec_state: 'requested' }))).toBe(true);
  expect(specInProgress(s(7, 'spec', 'todo', { spec_state: 'planning' }))).toBe(true);
  expect(specInProgress(s(7, 'spec', 'todo', { spec_state: 'needs_input' }))).toBe(true);
  expect(specInProgress(s(7, 'spec', 'todo', { spec_state: 'failed' }))).toBe(false);
  expect(specInProgress(s(7, 'spec', 'done', { spec_state: 'drafted' }))).toBe(false);
  expect(specInProgress(undefined)).toBe(false);
});

test('W5-6 未知的狀態照「略過」或原樣保守處理：沒有操作', () => {
  const v = view(s(3, 'board', 'skipped'));
  expect(v.statusLabel).toBe('略過');
  expect(v.actions).toEqual([]);
});

// ---------------------------------------------------------------- which step is open
test('W5-2 I7-002 目前步驟展開：next_step；全部完成時沒有展開的步驟（顯示完成畫面）', () => {
  expect(openStepOf(imp({ next_step: 2 }))).toBe(2);
  expect(openStepOf(imp({ next_step: 5 }))).toBe(5);
  expect(openStepOf(imp({ next_step: null, complete: true }))).toBeNull();
  expect(openStepOf({ id: I, view: 'fleet_admin', project_id: P, project_name: 'X', steps: [s(6, 'agents', 'todo')] })).toBe(6);
});

// ---------------------------------------------------------------- agents
test('W5-3 Agent：已指派的與可指派的分開；可指派的標出它補上哪些缺少的能力', () => {
  const step = s(6, 'agents', 'todo', {
    assigned_agents: [{ id: A1, unix_user: 'claude-ai01', capabilities: ['dev'], state: 'disabled', available: false }],
    available_agents: [], missing_capabilities: ['dev', 'review', 'validation'],
  });
  const all = [
    { id: A1, unix_user: 'claude-ai01', provider: 'claude', capabilities: ['dev'], state: 'disabled', heartbeat_at: null, current_attempt_id: null },
    { id: A2, unix_user: 'claude-ai02', provider: 'claude', capabilities: ['review', 'plan'], state: 'idle', heartbeat_at: null, current_attempt_id: null },
    { id: A3, unix_user: 'codex-1', provider: 'codex', capabilities: ['plan'], state: 'quarantined', heartbeat_at: null, current_attempt_id: null },
  ];
  const c = agentChoices(step, all);
  expect(c.assigned.map((a: { id: string }) => a.id)).toEqual([A1]);
  expect(c.assigned[0].available).toBe(false);
  expect(c.assignable.map((a: { id: string }) => a.id)).toEqual([A2, A3]);
  expect(c.assignable[0].covers).toEqual(['review']);
  expect(c.assignable[0].available).toBe(true);
  expect(c.assignable[1].covers).toEqual([]);
  expect(c.assignable[1].available, 'quarantined takes no work').toBe(false);
  expect(c.missing).toEqual(['dev', 'review', 'validation']);
  expect(agentChoices(step, undefined).assignable).toEqual([]);
});

// ---------------------------------------------------------------- form checks
test('W5-3 看板名稱：1–100 字（去掉前後空白）', () => {
  expect(boardNameProblem('')).toBe('請輸入看板名稱。');
  expect(boardNameProblem('   ')).toBe('請輸入看板名稱。');
  expect(boardNameProblem('x'.repeat(101))).toBe('看板名稱要 1–100 個字。');
  expect(boardNameProblem(' 舊專案 ')).toBeNull();
});

test('W5-3 既有看板：看板 id 與六欄都要是 Planka 數字 id，而且六欄各自不同', () => {
  const good = { backlog: '1', ready: '2', running: '3', waiting: '4', review: '5', done: '6' };
  expect(mappingProblem('9', good)).toBeNull();
  expect(mappingProblem('', good)).toBe('請輸入看板 id。');
  expect(mappingProblem('abc', good)).toBe('看板 id 要是 Planka 的數字 id。');
  expect(mappingProblem('9', { ...good, waiting: '' })).toBe('請填「等待處理」欄對應的 list id。');
  expect(mappingProblem('9', { ...good, done: 'x1' })).toBe('「Done」欄的 list id 要是數字。');
  expect(mappingProblem('9', { ...good, done: '1' })).toBe('每一欄要對應到不同的 list。');
});

test('W5-3 授權：至少一筆、帳號不能空白或重複、不能是自己、角色只有 owner／operator／viewer', () => {
  expect(grantProblem([], 'alice')).toBe('請至少加入一位使用者。');
  expect(grantProblem([{ username: ' ', role: 'viewer' }], 'alice')).toBe('帳號不能空白。');
  expect(grantProblem([{ username: 'alice', role: 'viewer' }], 'alice')).toBe('不能在這裡改自己的權限。');
  expect(grantProblem([{ username: 'bob', role: 'viewer' }, { username: 'bob', role: 'owner' }], 'alice')).toBe('「bob」重複列了兩次。');
  expect(grantProblem([{ username: 'bob', role: 'admin' }], 'alice')).toBe('角色只能是 owner、operator 或 viewer。');
  expect(grantProblem([{ username: 'bob', role: 'operator' }], 'alice')).toBeNull();
});

// ---------------------------------------------------------------- links
test('W5-3 轉給 fleet 管理員的網址就是這筆匯入的網址', () => {
  expect(shareUrl('https://cc.example', I)).toBe(`https://cc.example/projects/import/${I}`);
});

test('W5-5 完成畫面連到專案的規格頁與任務頁', () => {
  expect(doneLinks(P)).toEqual({ specs: `/projects/${P}/specs`, tasks: `/tasks?project_id=${P}` });
});

// ---------------------------------------------------------------- rendered views
test('W5-4 I7-004 只拿到 view: "fleet_admin" 的人只看到第 6 步與專案名稱', () => {
  const fleet = { id: I, view: 'fleet_admin', project_id: P, project_name: '舊系統',
    steps: [s(6, 'agents', 'todo', { assigned_agents: [], available_agents: [], missing_capabilities: ['dev'], hint: '缺 dev', additive_only: true })] };
  const html = renderToStaticMarkup(createElement(ImportView, { imp: fleet, me: me(['fleet_admin']), reload: noop, go: noop }));
  expect(html).toContain('舊系統');
  expect(html).toContain('data-testid="import-step-6"');
  for (const n of [1, 2, 3, 4, 5, 7]) expect(html, `step ${n} hidden`).not.toContain(`data-testid="import-step-${n}"`);
  expect(html).not.toContain('cc-sandbox');
  expect(html).toContain('data-view="fleet_admin"');
});

test('W5-2 七個步驟都列出名稱與狀態，目前步驟標成展開', () => {
  const html = renderToStaticMarkup(createElement(ImportView, { imp: imp(), me: me(['project_creator']), reload: noop, go: noop }));
  for (const n of [1, 2, 3, 4, 5, 6, 7]) expect(html).toContain(`data-testid="import-step-${n}"`);
  expect(html).toMatch(/data-testid="import-step-2"[^>]*data-open="true"|data-open="true"[^>]*data-testid="import-step-2"/);
  expect(html).toMatch(/data-testid="import-step-1"[^>]*data-open="false"|data-open="false"[^>]*data-testid="import-step-1"/);
  expect(html).toContain('data-status="blocked"');
  expect(html).toContain('cc-sandbox/app2');
});

test('W5-5 I7-001 全部完成時顯示完成畫面與兩個連結', () => {
  const st = [s(1, 'repo', 'done'), s(2, 'assess', 'done'), s(3, 'board', 'done', { project_id: P, board_id: '9' }), s(4, 'repository', 'done'),
    s(5, 'grants', 'done', { additive_only: true, grants: [] }), s(6, 'agents', 'done', { assigned_agents: [], available_agents: [], missing_capabilities: [] }),
    s(7, 'spec', 'done', { mode: 'self' })];
  const html = renderToStaticMarkup(createElement(ImportView, { imp: imp({ steps: st, complete: true, next_step: null, project_id: P }), me: me(['project_creator']), reload: noop, go: noop }));
  expect(html).toContain('data-testid="import-complete"');
  expect(html).toContain(`href="/projects/${P}/specs"`);
  expect(html).toContain(`href="/tasks?project_id=${P}"`);
});

test('W5-3 I7-003 評估結果：逐項顯示結果與後果、建議的第一個任務、偵測到的測試工具（沒有時說明）', () => {
  const assessment = { complete: true, checked_at: '2026-12-26T01:00:00Z', error: null,
    first_task_suggestion: '建議第一個任務：補 CI 與基本測試（.gitlab-ci.yml 加上一個會跑測試的指令）',
    items: [
      { name: 'has_main', status: 'pass', detail: '有 main 分支', value: null, consequence: null },
      { name: 'main_protected', status: 'fail', detail: 'main 沒有受保護', value: null, consequence: 'main 沒有受保護：人或工具可以直接推上 main，繞過審查與驗證' },
      { name: 'has_ci', status: 'fail', detail: 'main 沒有 .gitlab-ci.yml', value: null, consequence: '沒有 CI：驗證階段無法自動驗證，合併前只能靠人工確認' },
      { name: 'has_test_command', status: 'fail', detail: 'CI、package.json、Makefile 都沒有測試指令', value: null, consequence: '找不到測試指令：agent 無法自我檢查，驗證只能靠人工' },
      { name: 'repo_size', status: 'pass', detail: 'repo 大小 1.0 MiB', value: 1048576, consequence: null },
      { name: 'open_mrs', status: 'warn', detail: '3 個未合併的 MR', value: 3, consequence: '既有未合併的 MR 不由系統處理；合併時可能與 agent 的工作衝突' },
    ] };
  const render = (a: unknown, steps: Step[], next: number) =>
    renderToStaticMarkup(createElement(ImportView, { imp: imp({ assessment: a, steps, next_step: next }), me: me(['project_creator']), reload: noop, go: noop }));
  const doneSteps = fresh().map((x) => (x.step === 2 ? s(2, 'assess', 'done', { first_task_suggestion: assessment.first_task_suggestion }) : x));
  expect(render(assessment, doneSteps, 3), 'step 2 is closed: the next step is open').not.toContain('data-testid="import-assess-items"');
  const open = render(assessment, fresh(), 2);
  expect(open).toContain('data-testid="import-assess-items"');
  expect(open).toContain('沒有 CI：驗證階段無法自動驗證');
  expect(open).toContain('main 沒有受保護：人或工具可以直接推上 main');
  expect(open).toContain('不合格');
  expect(open).toContain('注意');
  expect(open).toContain('建議第一個任務：補 CI 與基本測試');
  expect(open).toMatch(/data-testid="import-test-tool" data-tool=""/);
  expect(open).toContain('沒有偵測到');
  expect(open).toContain('重新評估');
  const withTool = { ...assessment, items: assessment.items.map((i) => (i.name === 'has_test_command' ? { ...i, status: 'pass', value: 'pytest', consequence: null } : i)) };
  expect(render(withTool, fresh(), 2)).toMatch(/data-testid="import-test-tool" data-tool="pytest"/);
});

test('W5-3 I7-004 第 6 步：不是 fleet_admin 的發起人看到「需要 fleet 管理員完成這一步」與可以轉交的網址，沒有可勾選的 agent', () => {
  const st = fresh();
  st[2] = s(3, 'board', 'done', { project_id: P, board_id: '9' });
  st[5] = s(6, 'agents', 'blocked', { code: 'needs_fleet_admin', reason: '請管理員完成（需要 fleet_admin）', additive_only: true,
    assigned_agents: [{ id: A1, unix_user: 'claude-ai01', capabilities: ['dev'], state: 'idle', available: true }], available_agents: [],
    missing_capabilities: ['review', 'validation'], hint: '這個專案還沒有可接工、具備 review、validation 能力的 agent：任務會停在那個階段' });
  const html = renderToStaticMarkup(createElement(ImportView, { imp: imp({ steps: st, project_id: P, next_step: 6 }), me: me(['project_creator']), reload: noop, go: noop }));
  expect(html).toContain('data-testid="import-agents-need-admin"');
  expect(html).toContain('需要 fleet 管理員完成這一步');
  expect(html).toContain(`value="/projects/import/${I}"`);
  expect(html).not.toContain('data-testid="import-agent-check"');
  expect(html).toContain('data-missing="review,validation"');
  expect(html).toContain('claude-ai01');
  expect(html).toContain('additive_only');
});
