// I7-103 匯入精靈畫面的權限：沒有 project_creator／repo_admin 的人進不了精靈；沒有 fleet_admin 不能做第 6 步、只拿到轉交網址；
// 只拿到 view: "fleet_admin" 的人只看到第 6 步與專案名稱（W5 1、3、4；ADR-0024 I7-004。extension case, not in the frozen catalog:
// dev regression）。
// Given outsider 有 project_creator、沒有 fleet_admin，已用 app2 開始匯入並建好看板；owner 這個帳號暫時沒有 project_creator／repo_admin；
//       operator 有 fleet_admin
// When owner 打開「匯入既有專案」與這筆匯入的網址；outsider 打開第 6 步、並直接呼叫 PUT /imports/{id}/agents；operator 打開這筆匯入
// Then owner 兩個網址都看到無權限，沒有任何操作按鈕；outsider 看到「需要 fleet 管理員完成這一步」與網址、沒有可勾選的 agent，API 回 403
//      needs_fleet_admin；operator 只看到第 6 步與專案名稱，看不到 repo 路徑與其他步驟
import { test, expect, checkpoint } from '../support/fixtures';
import { engineAdmin, engineLogin, engineUrl, idem, s1Env, webLogin, type EngineApi, type Role } from '../support/s1';
import { app2Target, makeRepoAdmin } from '../support/r4';
import type { APIRequestContext } from '@playwright/test';

type Imp = { id: string; project_id: string | null };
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
