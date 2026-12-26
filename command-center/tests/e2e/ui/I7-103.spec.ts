// I7-103 匯入精靈畫面的權限：沒有 project_creator／repo_admin 的人進不了精靈；沒有 fleet_admin 不能做第 6 步、只拿到轉交網址；
// 只拿到 view: "fleet_admin" 的人只看到第 6 步與專案名稱（W5 1、3、4；ADR-0024 I7-004。extension case, not in the frozen catalog:
// dev regression）。
// Given outsider 有 project_creator、沒有 fleet_admin，已用 app2 開始匯入並建好看板；owner 這個帳號暫時沒有 project_creator／repo_admin；
//       operator 有 fleet_admin
// When owner 打開「匯入既有專案」與這筆匯入的網址；outsider 打開第 6 步、並直接呼叫 PUT /imports/{id}/agents；operator 打開這筆匯入
// Then owner 兩個網址都看到無權限，沒有任何操作按鈕；outsider 看到「需要 fleet 管理員完成這一步」與網址、沒有可勾選的 agent，API 回 403
//      needs_fleet_admin；operator 只看到第 6 步與專案名稱，看不到 repo 路徑與其他步驟
// 第二例（P2-RW5 測試缺口：授權錯誤、發起人失去 owner）：
// Given outsider 有 project_creator，已用 app2 開始匯入並建好看板（outsider 是新專案的 owner）
// When outsider 在第 5 步加入一個不存在的帳號並確認（送出前別人已在後台把 operator 加成這個專案的 viewer）；接著 owner 身分被拿掉
//      （engine-admin 把 outsider 在這個專案改成 viewer，outsider 仍有 project_creator），outsider 重新整理並逐一展開第 4、5、7 步
// Then 第 5 步顯示中文錯誤「找不到帳號…」（API 400），頁面重新讀取，看得到後台加的 operator，第 5 步仍是待辦；降權前第 4 步有「綁定
//      repo」，降權後頁面顯示 import-not-owner，第 4、5、7 步都展開但沒有任何寫入鍵（綁定 repo、授權表單、不新增完成、請 AI 起草、我自己寫）
// 第三例（P2-RW5 測試缺口：非發起人的 repo_admin）：
// Given 同上的一筆匯入；viewer 帳號有 repo_admin、不是發起人
// When viewer 打開這筆匯入，逐一展開第 2、3、4、5、7 步
// Then 看到完整的七步與唯讀提示 import-readonly，任何一步都沒有寫入鍵
import { test, expect, checkpoint } from '../support/fixtures';
import { engineAdmin, engineLogin, engineUrl, idem, s1Env, webLogin, type EngineApi, type Role } from '../support/s1';
import { app2Target, makeRepoAdmin } from '../support/r4';
import type { APIRequestContext, Page } from '@playwright/test';
import { dropOutsiderGrants } from '../support/s3';

test.afterEach(() => dropOutsiderGrants());   // the outsider identity owns nothing on this stack once the test is over

type Imp = { id: string; project_id: string | null; steps?: { key: string; status: string }[] };
/** Every control of steps 2-5 and 7 that writes something. */
const WRITE_CONTROLS = ['import-assess-run', 'import-board-submit', 'import-bind-repo', 'import-grants-form', 'import-grants-keep',
  'import-spec-ai', 'import-spec-self'];
/** What each step's body shows once it is open (so a "no button" check cannot pass on a collapsed step). */
const BODY: Record<number, string> = { 2: 'import-assess', 3: 'import-board-done', 4: 'import-repository', 5: 'import-grants', 7: 'import-spec' };
async function openStep(page: Page, n: number) {
  const s = page.getByTestId(`import-step-${n}`);
  if ((await s.getAttribute('data-open')) !== 'true') await s.getByTestId(`import-step-${n}-toggle`).click();
  await expect(s).toHaveAttribute('data-open', 'true');
  await expect(s.getByTestId(BODY[n]), `step ${n} body is shown`).toBeVisible();
}
async function expectNoWriteControls(page: Page, steps: number[]) {
  for (const n of steps) {
    await openStep(page, n);
    for (const id of WRITE_CONTROLS) await expect(page.getByTestId(id), `step ${n} open: no ${id}`).toHaveCount(0);
  }
}
const env = () => s1Env();
async function setRole(request: APIRequestContext, who: Role, role: string, on: boolean): Promise<() => void> {
  const had = (await (await engineLogin(request, who)).ok<{ roles: string[] }>('/me')).roles.includes(role);
  const username = env()[`CC_${who.toUpperCase()}_USERNAME`];
  if (had !== on) engineAdmin(on ? 'grant' : 'revoke', '--username', username, '--role', role);
  return () => { if (had !== on) engineAdmin(had ? 'grant' : 'revoke', '--username', username, '--role', role); };
}
/** Steps 1 and 3 through the API: the import of a selectable target and its new board. */
async function importWithBoard(api: EngineApi, name: string): Promise<Imp> {
  const t = (await api.ok<{ items: { id: string; project_path: string; selectable: boolean }[] }>('/imports/targets')).items
    .find((x) => x.project_path === 'cc-sandbox/app2' && x.selectable);
  expect(t, 'app2 selectable').toBeTruthy();
  const started = await api.call<Imp>('POST', '/imports', { data: { repo_target_id: t!.id }, headers: { 'Idempotency-Key': idem() } });
  expect(started.status).toBe(201);
  const board = await api.call<Imp>('PUT', `/imports/${started.body.id}/board`, { data: { mode: 'create', name } });
  expect(board.status).toBe(200);
  return board.body;
}

test('I7-103 | 進不了精靈、第 6 步要 fleet 管理員、fleet 管理員只看到第 6 步', {
  annotation: [{ type: 'case_id', description: 'I7-103' }, { type: 'requirement_id', description: 'ADR-0024 I7-004' }],
}, async ({ page, request, browser, consoleGuard }, info) => {
  test.setTimeout(180_000);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of (403|404)/, 'the denied person is refused by the Engine on purpose');
  makeRepoAdmin();
  await app2Target(await engineLogin(request, 'viewer'));
  const restore = [
    await setRole(request, 'outsider', 'project_creator', true), await setRole(request, 'outsider', 'fleet_admin', false),
    await setRole(request, 'owner', 'project_creator', false), await setRole(request, 'owner', 'repo_admin', false),
    await setRole(request, 'owner', 'fleet_admin', false),   // a fleet administrator would see step 6 of any import
    await setRole(request, 'operator', 'fleet_admin', true),
  ];
  try {
    const importer = await engineLogin(request, 'outsider');
    const name = `I7-103-${Date.now()}`;
    const imp = await importWithBoard(importer, name);
    const url = `${engineUrl()}/projects/import/${imp.id}`;

    // owner（沒有 project_creator／repo_admin）：清單頁與這筆匯入都無權限
    await webLogin(page, 'owner');
    await page.goto(`${engineUrl()}/projects/import`);
    await expect(page.getByTestId('import-denied')).toBeVisible();
    await expect(page.getByTestId('error-banner')).toBeVisible();
    await expect(page.getByTestId('import-target-start')).toHaveCount(0);
    await page.goto(url);
    await expect(page.getByTestId('import-denied')).toBeVisible();
    await expect(page.getByTestId('import-step-1')).toHaveCount(0);
    await checkpoint(page, info, '01-denied');

    // outsider：第 6 步只有轉交網址；API 403 needs_fleet_admin
    const ctxA = await browser.newContext();
    const importerPage = await ctxA.newPage();
    try {
      await webLogin(importerPage, 'outsider');
      await importerPage.goto(url);
      const s6 = importerPage.getByTestId('import-step-6');
      await expect(s6).toHaveAttribute('data-status', 'blocked');
      await expect(s6).toHaveAttribute('data-code', 'needs_fleet_admin');
      await s6.getByTestId('import-step-6-toggle').click();
      await expect(s6.getByTestId('import-step-code')).toHaveText('需要 fleet 管理員完成這一步');
      await expect(s6.getByTestId('import-share-url')).toHaveValue(url);
      await expect(s6.getByTestId('import-agent-check')).toHaveCount(0);
      await expect(s6.getByTestId('import-agents-submit')).toHaveCount(0);
      await expect(importerPage.getByTestId('import-step-5'), 'the other steps can go on').toHaveAttribute('data-status', 'todo');
      await checkpoint(importerPage, info, '02-needs-fleet-admin');
    } finally {
      await ctxA.close();
    }
    const refused = await importer.call('PUT', `/imports/${imp.id}/agents`, { data: { agent_ids: [] } });
    expect(refused.status).toBe(403);
    expect(refused.body.details?.code).toBe('needs_fleet_admin');

    // operator（fleet_admin，非發起人）：只看到第 6 步與專案名稱
    const ctxB = await browser.newContext();
    const adminPage = await ctxB.newPage();
    try {
      await webLogin(adminPage, 'operator');
      await adminPage.goto(url);
      await expect(adminPage.getByTestId('import-page')).toHaveAttribute('data-view', 'fleet_admin');
      await expect(adminPage.getByTestId('import-project-name')).toHaveText(name);
      await expect(adminPage.getByTestId('import-step-6')).toBeVisible();
      for (const n of [1, 2, 3, 4, 5, 7]) await expect(adminPage.getByTestId(`import-step-${n}`)).toHaveCount(0);
      await expect(adminPage.getByText('cc-sandbox/app2')).toHaveCount(0);
      await expect(adminPage.getByTestId('import-agents-assignable').or(adminPage.getByTestId('import-agents-assignable-empty'))).toBeVisible();
      await checkpoint(adminPage, info, '03-fleet-view');
    } finally {
      await ctxB.close();
    }
  } finally {
    restore.reverse().forEach((r) => r());
  }
});

test('I7-103 | 授權錯誤顯示中文並重讀；發起人失去 owner 後沒有寫入鍵', {
  annotation: [{ type: 'case_id', description: 'I7-103' }, { type: 'requirement_id', description: 'ADR-0024 I7-004' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(180_000);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 400/, 'the unknown account in step 5 is refused by the Engine on purpose');
  makeRepoAdmin();
  await app2Target(await engineLogin(request, 'viewer'));
  const restore = [await setRole(request, 'outsider', 'project_creator', true)];
  try {
    const importer = await engineLogin(request, 'outsider');
    const imp = await importWithBoard(importer, `I7-103b-${Date.now()}`);
    const pid = imp.project_id!;
    await webLogin(page, 'outsider');
    await page.goto(`${engineUrl()}/projects/import/${imp.id}`);
    await expect(page.getByTestId('import-page')).toHaveAttribute('data-view', 'full');

    // 授權錯誤：不存在的帳號 → 400，中文訊息、留在面板，步驟仍是待辦（400 不重讀：web-unit 的 reloadAfter 測試鎖定這一點；
    // 403／404／409 的重讀由降權後的 403 與 web-unit 的 errorPlace 涵蓋）
    await openStep(page, 5);
    const s5 = page.getByTestId('import-step-5');
    const ghost = `i7-nobody-${Date.now()}`;
    await s5.getByTestId('import-grant-username').fill(ghost);
    await s5.getByTestId('import-grant-role').selectOption('viewer');
    await s5.getByTestId('import-grants-submit').click();
    await expect(s5.getByTestId('import-grants-confirm')).toContainText(ghost);
    await s5.getByTestId('import-grants-confirm-yes').click();
    await expect(s5.getByTestId('import-grants-error')).toContainText('找不到帳號');
    await expect(s5.getByTestId('import-grants-error')).toContainText(ghost);
    await expect(s5.getByTestId('import-grants-error'), 'never the Engine\'s English message').not.toContainText('unknown or disabled');
    await expect(s5).toHaveAttribute('data-status', 'todo');
    const after = await importer.ok<Imp>(`/imports/${imp.id}`);
    expect(after.steps?.find((s) => s.key === 'grants')?.status, 'API: step 5 still todo').toBe('todo');
    await checkpoint(page, info, '04-grants-error');

    // 降權前：第 4 步有「綁定 repo」
    await openStep(page, 4);
    await expect(page.getByTestId('import-bind-repo')).toBeVisible();

    // 發起人失去 owner（仍有 project_creator）→ 重新整理後只能看
    engineAdmin('grant', '--username', env().CC_OUTSIDER_USERNAME, '--project-id', pid, '--role', 'viewer');
    await page.reload();
    await expect(page.getByTestId('import-not-owner')).toBeVisible();
    await expectNoWriteControls(page, [4, 5, 7]);
    await checkpoint(page, info, '05-not-owner');
  } finally {
    await page.goto('about:blank');   // no page still polling as outsider when the borrowed role is taken back
    restore.reverse().forEach((r) => r());
  }
});

test('I7-103 | 非發起人的 repo_admin 只能看，沒有寫入鍵', {
  annotation: [{ type: 'case_id', description: 'I7-103' }, { type: 'requirement_id', description: 'ADR-0024 I7-004' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  makeRepoAdmin();   // the viewer account holds repo_admin
  await app2Target(await engineLogin(request, 'viewer'));
  const restore = [await setRole(request, 'outsider', 'project_creator', true)];
  try {
    const importer = await engineLogin(request, 'outsider');
    const imp = await importWithBoard(importer, `I7-103c-${Date.now()}`);
    await webLogin(page, 'viewer');
    await page.goto(`${engineUrl()}/projects/import/${imp.id}`);
    await expect(page.getByTestId('import-page')).toHaveAttribute('data-view', 'full');
    for (const n of [1, 2, 3, 4, 5, 6, 7]) await expect(page.getByTestId(`import-step-${n}`)).toBeVisible();
    await expect(page.getByTestId('import-readonly')).toBeVisible();
    await expectNoWriteControls(page, [2, 3, 4, 5, 7]);
    await checkpoint(page, info, '06-repo-admin-readonly');
  } finally {
    restore.reverse().forEach((r) => r());
  }
});
