// I7-105 匯入精靈第 3 步「綁定既有看板」：表單檢查、確認後才送、兩種 409 顯示在頁面上方的提示、成功後六欄照填的對應綁定（W5 3；
// ADR-0024 I7-001 的既有看板路徑；P2-RW5 測試缺口。extension case, not in the frozen catalog: dev regression）。
// Given operator 有 project_creator 且帳號連結了 Planka 身分；Planka 管理員建了一個有六個 list 的看板（operator 與 Command Center 的
//       Planka service user 一開始都不是成員）；operator 已用 app2 開始兩筆匯入 A、B（API）
// When operator 在 A 的第 3 步選「綁定既有看板」：先填兩欄相同的 list 送出；改正後送出、在確認時取消；再送出並確認；把 operator 與
//      service user 加為看板的編輯者後再送出，用鍵盤（Enter）確認；接著在 B 的第 3 步綁同一個看板
// Then 兩欄相同時顯示表單錯誤（import-board-error），不出現確認；確認文字寫明看板 id 與「預設授權」，取消什麼都不送；看板不能用時頁面上方
//      顯示 import-flash「這個看板不能用…」，A 仍沒有專案；成功後第 3 步完成並顯示看板 id，Engine 的 list_mapping 就是填的六欄；
//      B 顯示 import-flash「這個看板已經是另一個專案的看板了…」，B 仍沒有專案；API 與 DB 同上
import { test, expect, checkpoint } from '../support/fixtures';
import { dbCount, dbq, engineAdmin, engineLogin, engineUrl, idem, PlankaS1, s1Env, webLogin, type EngineApi, type Role } from '../support/s1';
import { app2Target, makeRepoAdmin } from '../support/r4';
import type { APIRequestContext, Page } from '@playwright/test';

type Imp = { id: string; project_id: string | null; steps: { key: string; status: string; board_id?: string | null }[] };
const LIST_KEYS = ['backlog', 'ready', 'running', 'waiting', 'review', 'done'] as const;
type Lists = Record<(typeof LIST_KEYS)[number], string>;

const env = () => s1Env();
async function setRole(request: APIRequestContext, who: Role, role: string, on: boolean): Promise<() => void> {
  const had = (await (await engineLogin(request, who)).ok<{ roles: string[] }>('/me')).roles.includes(role);
  const username = env()[`CC_${who.toUpperCase()}_USERNAME`];
  if (had !== on) engineAdmin(on ? 'grant' : 'revoke', '--username', username, '--role', role);
  return () => { if (had !== on) engineAdmin(had ? 'grant' : 'revoke', '--username', username, '--role', role); };
}
async function startImport(api: EngineApi): Promise<Imp> {
  const t = (await api.ok<{ items: { id: string; project_path: string; selectable: boolean }[] }>('/imports/targets')).items
    .find((x) => x.project_path === 'cc-sandbox/app2' && x.selectable);
  expect(t, 'app2 selectable').toBeTruthy();
  const started = await api.call<Imp>('POST', '/imports', { data: { repo_target_id: t!.id }, headers: { 'Idempotency-Key': idem() } });
  expect(started.status).toBe(201);
  return started.body;
}
/** A Planka board with the six lists, made by the Planka administrator; nobody else is on it yet. */
async function plankaBoard(pk: PlankaS1, label: string): Promise<{ boardId: string; lists: Lists }> {
  const proj = (await pk.post('/api/projects', { type: 'private', name: `${label} 專案` })).item;
  const board = (await pk.post(`/api/projects/${proj.id}/boards`, { name: `${label} 看板`, position: 65536 })).item;
  const lists = {} as Lists;
  for (const [i, k] of LIST_KEYS.entries()) {
    lists[k] = String((await pk.post(`/api/boards/${board.id}/lists`, { type: 'active', name: k, position: 65536 * (i + 1) })).item.id);
  }
  return { boardId: String(board.id), lists };
}
const step3 = (page: Page) => page.getByTestId('import-step-3');
/** Opens step 3 (if the re-read closed it), chooses 「綁定既有看板」 and fills the board id and the six list ids. */
async function fillExisting(page: Page, boardId: string, lists: Lists) {
  const s3 = step3(page);
  if ((await s3.getAttribute('data-open')) !== 'true') await s3.getByTestId('import-step-3-toggle').click();
  await s3.getByTestId('import-board-mode-existing').check();
  await s3.getByTestId('import-board-id').fill(boardId);
  for (const k of LIST_KEYS) await s3.getByTestId(`import-board-list-${k}`).fill(lists[k]);
}
const bindings = (boardId: string) => dbCount('select count(*)::int as n from engine.board_bindings where board_id = $1', [boardId]);

test('I7-105 | 綁定既有看板：表單檢查、取消、兩種 409、鍵盤確認後成功', {
  annotation: [{ type: 'case_id', description: 'I7-105' }, { type: 'requirement_id', description: 'ADR-0024 I7-001' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(240_000);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 409/,
    'binding a board the person cannot use, and a board that already is a project, are refused by the Engine on purpose');
  makeRepoAdmin();
  await app2Target(await engineLogin(request, 'viewer'));
  const restore = [await setRole(request, 'operator', 'project_creator', true)];
  try {
    const importer = await engineLogin(request, 'operator');
    const service = env().CC_PLANKA_SERVICE_USER_ID;
    expect(service, 'Planka service user id known').toMatch(/^\d+$/);
    const pk = await PlankaS1.login(request);
    // scripts/env-up.sh links the operator to the stack's Planka administrator, the account PlankaS1 signs in with (the
    // read-only database role of the tests may not read engine.users)
    const planka = (await pk.me()).id;
    expect(planka, 'operator is linked to a Planka identity').toBeTruthy();
    const { boardId, lists } = await plankaBoard(pk, `I7-105-${Date.now()}`);
    const a = await startImport(importer);
    const b = await startImport(importer);

    await webLogin(page, 'operator');
    await page.goto(`${engineUrl()}/projects/import/${a.id}`);
    const s3 = step3(page);
    await expect(s3).toHaveAttribute('data-status', 'todo');

    // 表單檢查：兩欄填同一個 list → 錯誤、不出現確認
    await fillExisting(page, boardId, { ...lists, done: lists.backlog });
    await s3.getByTestId('import-board-submit').click();
    await expect(s3.getByTestId('import-board-error')).toContainText('不同的 list');
    await expect(s3.getByTestId('import-board-confirm')).toHaveCount(0);

    // 改正後送出 → 確認寫明看板與預設授權；取消什麼都不送
    await s3.getByTestId('import-board-list-done').fill(lists.done);
    await s3.getByTestId('import-board-submit').click();
    const confirm = s3.getByTestId('import-board-confirm');
    await expect(confirm).toContainText(boardId);
    await expect(confirm).toContainText('預設授權');
    await s3.getByTestId('import-board-confirm-no').click();
    await expect(confirm).toHaveCount(0);
    expect((await importer.ok<Imp>(`/imports/${a.id}`)).project_id, 'a cancelled confirmation binds nothing').toBeNull();
    expect(bindings(boardId)).toBe(0);
    await checkpoint(page, info, '01-existing-form');

    // 看板不能用（operator 與 service user 都不是成員）→ 409 board_not_available，頁面上方的提示
    await s3.getByTestId('import-board-submit').click();
    await s3.getByTestId('import-board-confirm-yes').click();
    await expect(page.getByTestId('import-flash')).toContainText('這個看板不能用');
    await expect(s3).toHaveAttribute('data-status', 'todo');
    expect((await importer.ok<Imp>(`/imports/${a.id}`)).project_id).toBeNull();
    expect(bindings(boardId)).toBe(0);
    await checkpoint(page, info, '02-board-not-available');

    // 成為看板的編輯者後再送：用鍵盤確認 → 成功
    await pk.post(`/api/boards/${boardId}/board-memberships`, { userId: service, role: 'editor' });
    // (the importer's Planka identity made this board, so it already is a member: only the service user was missing)
    expect((await pk.get(`/api/boards/${boardId}`)).included.boardMemberships.map((m: { userId: string }) => String(m.userId))).toContain(String(planka));
    await fillExisting(page, boardId, lists);
    await s3.getByTestId('import-board-submit').click();
    await s3.getByTestId('import-board-confirm-yes').focus();
    await expect(s3.getByTestId('import-board-confirm-yes')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(s3).toHaveAttribute('data-status', 'done');
    const bound = await importer.ok<Imp>(`/imports/${a.id}`);
    expect(bound.project_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(bound.steps.find((s) => s.key === 'board')?.board_id).toBe(boardId);
    const mapping = dbq<{ list_mapping: Record<string, string> }>('select list_mapping from engine.board_bindings where project_id = $1',
      [bound.project_id])[0]?.list_mapping;
    expect(Object.fromEntries(Object.entries(mapping ?? {}).map(([k, v]) => [k, String(v)])), 'the six columns as filled in').toEqual(lists);
    if ((await s3.getAttribute('data-open')) !== 'true') await s3.getByTestId('import-step-3-toggle').click();
    await expect(s3.getByTestId('import-board-done')).toContainText(boardId);
    await checkpoint(page, info, '03-existing-bound');

    // 同一個看板再綁到 B → 409 board_already_bound
    await page.goto(`${engineUrl()}/projects/import/${b.id}`);
    await fillExisting(page, boardId, lists);
    await step3(page).getByTestId('import-board-submit').click();
    await step3(page).getByTestId('import-board-confirm-yes').click();
    await expect(page.getByTestId('import-flash')).toContainText('已經是另一個專案的看板');
    await expect(step3(page)).toHaveAttribute('data-status', 'todo');
    expect((await importer.ok<Imp>(`/imports/${b.id}`)).project_id, 'B got no project').toBeNull();
    expect(bindings(boardId), 'still one binding of the board').toBe(1);
    await checkpoint(page, info, '04-board-already-bound');
  } finally {
    await page.goto('about:blank');   // no page still polling as operator when the borrowed role is taken back
    restore.reverse().forEach((r) => r());
  }
});
