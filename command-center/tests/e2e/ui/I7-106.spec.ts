// I7-106 匯入精靈第 4 步綁 repo 要先確認，確認文字講明目前的綁定與要綁的 repo；第 5、6 步沒有要加的人或 agent 時可以「不新增，完成
// 這一步」（W5 3、5；FIX-W5 第 2、5 項；ADR-0024 I7-001。extension case, not in the frozen catalog: dev regression）。
// Given outsider 有 project_creator、沒有 fleet_admin，已用 app2 開始匯入並建好看板（新專案沒有綁 repo、沒有指派 agent）；operator 有
//       fleet_admin
// When outsider 在第 4 步按「綁定 repo」後先取消、再按一次並確認；在第 5 步按「不新增，完成這一步」並確認；operator 打開轉交網址，
//      在第 6 步按「不新增，完成這一步」並確認
// Then 綁定前出現確認，文字寫明「目前沒有綁定」與 cc-sandbox/app2；取消什麼都不送（API 第 4 步仍待辦、專案沒有 repo 綁定），確認後第 4 步
//      完成、專案綁到 gitlab；第 5 步完成且授權沒有變（API 同）；第 6 步完成、沒有指派任何 agent（API 同），缺少能力的警告
//      import-agents-missing 仍顯示（dev、review、validation）
import { test, expect, checkpoint } from '../support/fixtures';
import { engineAdmin, engineLogin, engineUrl, idem, s1Env, webLogin, type EngineApi, type Role } from '../support/s1';
import { app2Target, makeRepoAdmin } from '../support/r4';
import type { APIRequestContext, Page } from '@playwright/test';
import { dropOutsiderGrants } from '../support/s3';

test.afterEach(() => dropOutsiderGrants());   // the outsider identity owns nothing on this stack once the test is over

type Step = { key: string; status: string; grants?: { username: string; role: string }[]; assigned_agents?: { id: string }[];
  missing_capabilities?: string[] };
type Imp = { id: string; project_id: string | null; steps: Step[] };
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
const stepOf = (imp: Imp, key: string) => imp.steps.find((s) => s.key === key)!;
async function openStep(page: Page, n: number) {
  const s = page.getByTestId(`import-step-${n}`);
  if ((await s.getAttribute('data-open')) !== 'true') await s.getByTestId(`import-step-${n}-toggle`).click();
  await expect(s).toHaveAttribute('data-open', 'true');
}

test('I7-106 | 綁 repo 先確認；第 5、6 步可以不新增就完成', {
  annotation: [{ type: 'case_id', description: 'I7-106' }, { type: 'requirement_id', description: 'ADR-0024 I7-001' }],
}, async ({ page, request, browser }, info) => {
  test.setTimeout(240_000);
  makeRepoAdmin();
  await app2Target(await engineLogin(request, 'viewer'));
  const restore = [
    await setRole(request, 'outsider', 'project_creator', true), await setRole(request, 'outsider', 'fleet_admin', false),
    await setRole(request, 'operator', 'fleet_admin', true),
  ];
  try {
    const importer = await engineLogin(request, 'outsider');
    const imp = await importWithBoard(importer, `I7-106-${Date.now()}`);
    const pid = imp.project_id!;
    const url = `${engineUrl()}/projects/import/${imp.id}`;
    await webLogin(page, 'outsider');
    await page.goto(url);

    // 第 4 步：先確認；取消什麼都不送
    await openStep(page, 4);
    const s4 = page.getByTestId('import-step-4');
    await s4.getByTestId('import-bind-repo').click();
    const confirm = s4.getByTestId('import-repository-confirm');
    await expect(confirm).toBeVisible();
    await expect(confirm, 'names the current binding').toContainText('目前沒有綁定');
    await expect(confirm, 'names the repo it binds').toContainText('cc-sandbox/app2');
    await s4.getByTestId('import-repository-confirm-no').click();
    await expect(confirm).toHaveCount(0);
    await expect(s4.getByTestId('import-bind-repo')).toBeVisible();
    expect(stepOf(await importer.ok<Imp>(`/imports/${imp.id}`), 'repository').status, 'a cancelled confirmation binds nothing').toBe('todo');
    expect((await importer.ok<{ repo_binding: string | null }>(`/projects/${pid}/repository`)).repo_binding).not.toBe('gitlab');
    await checkpoint(page, info, '01-repository-confirm');
    await s4.getByTestId('import-bind-repo').click();
    await s4.getByTestId('import-repository-confirm-yes').click();
    await expect(s4).toHaveAttribute('data-status', 'done');
    expect((await importer.ok<{ repo_binding: string | null }>(`/projects/${pid}/repository`)).repo_binding).toBe('gitlab');

    // 第 5 步：不新增，完成這一步
    const grantsBefore = stepOf(await importer.ok<Imp>(`/imports/${imp.id}`), 'grants').grants;
    await openStep(page, 5);
    const s5 = page.getByTestId('import-step-5');
    await expect(s5.getByTestId('import-grants-keep')).toContainText('不新增，完成這一步');
    await s5.getByTestId('import-grants-keep').click();
    await expect(s5.getByTestId('import-grants-keep-confirm')).toBeVisible();
    await s5.getByTestId('import-grants-keep-confirm-yes').click();
    await expect(s5).toHaveAttribute('data-status', 'done');
    const afterGrants = stepOf(await importer.ok<Imp>(`/imports/${imp.id}`), 'grants');
    expect(afterGrants.status, 'API: step 5 done with an empty list').toBe('done');
    expect(afterGrants.grants, 'nobody added or changed').toEqual(grantsBefore);
    await checkpoint(page, info, '02-grants-kept');

    // 第 6 步：operator（fleet_admin）打開轉交網址 → 不新增，完成這一步；缺少能力的警告仍在
    const ctx = await browser.newContext();
    const adminPage = await ctx.newPage();
    try {
      await webLogin(adminPage, 'operator');
      await adminPage.goto(url);
      await expect(adminPage.getByTestId('import-page')).toHaveAttribute('data-view', 'fleet_admin');
      const s6 = adminPage.getByTestId('import-step-6');
      await expect(s6).toHaveAttribute('data-open', 'true');
      await expect(s6.getByTestId('import-agents-missing')).toHaveAttribute('data-missing', 'dev,review,validation');
      await s6.getByTestId('import-agents-keep').click();
      await expect(s6.getByTestId('import-agents-keep-confirm')).toBeVisible();
      await s6.getByTestId('import-agents-keep-confirm-yes').click();
      await expect(s6).toHaveAttribute('data-status', 'done');
      await expect(s6.getByTestId('import-agents-missing'), 'the missing capabilities are still pointed out').toBeVisible();
      await expect(s6.getByTestId('import-agents-missing')).toHaveAttribute('data-missing', 'dev,review,validation');
      await checkpoint(adminPage, info, '03-agents-kept');
    } finally {
      await ctx.close();
    }
    const agents = stepOf(await importer.ok<Imp>(`/imports/${imp.id}`), 'agents');
    expect(agents.status, 'API: step 6 done with an empty list').toBe('done');
    expect(agents.assigned_agents ?? [], 'no agent assigned').toEqual([]);
    expect(agents.missing_capabilities).toEqual(['dev', 'review', 'validation']);
  } finally {
    await page.goto('about:blank');   // no page still polling as outsider when the borrowed roles are taken back
    restore.reverse().forEach((r) => r());
  }
});
