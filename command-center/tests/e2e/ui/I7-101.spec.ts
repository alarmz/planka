// I7-101 匯入精靈畫面：從 sandbox repo 走完七步，中途重新整理與換人開啟都從後端狀態接續（W5 1–3、5；ADR-0024 I7-001／I7-002。
// extension case, not in the frozen catalog: dev regression）。
// Given 一個 sandbox GitLab repo target（cc-sandbox/app2，測試連線通過；id 從 GET /imports/targets 取得），outsider 有 project_creator
//       但沒有 fleet_admin，operator 有 fleet_admin，一個具備 dev／review／validation 的 agent 還沒指派到新專案
// When outsider 在「匯入既有專案」選這個 target 開始；評估；重新整理；建新看板；綁 repo；把 viewer 加為 viewer；
//      第 6 步把畫面上的網址交給 operator，operator 打開後勾選 agent 指派；outsider 重新整理後選「我自己寫」
// Then 每一步完成後狀態變「完成」，重新整理後停在下一步；評估逐項列出並顯示偵測到的測試工具；第 6 步 outsider 只看到「需要 fleet 管理員」
//      與可轉交的網址，operator 只看到第 6 步與專案名稱；全部完成後顯示完成畫面並能開規格頁；API 與 DB：同一個匯入只建了一個專案、
//      repo 已綁、viewer 有 viewer 權限、agent 已指派；1024px 沒有橫向捲動
import { test, expect, checkpoint } from '../support/fixtures';
import { dbCount, engineAdmin, engineLogin, engineUrl, s1Env, seedBoard, webLogin, type EngineApi, type Role } from '../support/s1';
import { app2Target, makeRepoAdmin } from '../support/r4';
import { registerFleetAgent, tmpDir } from '../support/s2';
import type { APIRequestContext, Page } from '@playwright/test';

type Step = { step: number; key: string; status: string; code: string | null; grants?: { username: string; role: string }[];
  assigned_agents?: { id: string }[] };
type Imp = { id: string; view: string; project_id: string | null; steps: Step[]; complete: boolean; next_step: number | null };

// Helpers this spec needs that tests/e2e/support does not have (global roles of the test accounts, restored afterwards).
const env = () => s1Env();
/** Gives `who` a global role for this test and returns the undo (a role the account already had is left alone). Logs in with
 * `request`, so call it before the session the test keeps using. */
async function ensureRole(request: APIRequestContext, who: Role, role: string): Promise<() => void> {
  const had = (await (await engineLogin(request, who)).ok<{ roles: string[] }>('/me')).roles.includes(role);
  const username = env()[`CC_${who.toUpperCase()}_USERNAME`];
  if (!had) engineAdmin('grant', '--username', username, '--role', role);
  return () => { if (!had) engineAdmin('revoke', '--username', username, '--role', role); };
}
async function targetId(api: EngineApi, path: string): Promise<string> {
  const t = await api.ok<{ items: { id: string; project_path: string; selectable: boolean }[] }>('/imports/targets');
  const hit = t.items.find((x) => x.project_path === path && x.selectable);
  expect(hit, `${path} is offered and selectable in GET /imports/targets`).toBeTruthy();
  return hit!.id;
}
const step = (page: Page, n: number) => page.getByTestId(`import-step-${n}`);
async function expectStatus(page: Page, n: number, status: string) {
  await expect(step(page, n), `step ${n} is ${status}`).toHaveAttribute('data-status', status);
}

test('I7-101 | 從 sandbox repo 走完七步；重新整理與換人開啟都接續', {
  annotation: [{ type: 'case_id', description: 'I7-101' }, { type: 'requirement_id', description: 'ADR-0024 I7-001' },
    { type: 'requirement_id', description: 'ADR-0024 I7-002' }],
}, async ({ page, request, browser }, info) => {
  test.setTimeout(240_000);
  makeRepoAdmin();
  const admin = await engineLogin(request, 'viewer');
  await app2Target(admin);
  const restore = [await ensureRole(request, 'outsider', 'project_creator'), await ensureRole(request, 'operator', 'fleet_admin')];
  const scratch = await seedBoard(request, `I7-101-agents-${Date.now()}`);
  const agent = registerFleetAgent(tmpDir('i7-101'), 'claude-ai01', [scratch.projectId], ['dev', 'review', 'validation']);
  try {
    const importer = await engineLogin(request, 'outsider');
    const tid = await targetId(importer, 'cc-sandbox/app2');

    // 第 1 步：清單頁選 target 開始
    await webLogin(page, 'outsider');
    await page.goto(`${engineUrl()}/projects/import`);
    await expect(page.getByTestId('import-list-page')).toBeVisible();
    const row = page.locator(`[data-testid="import-target"][data-target-id="${tid}"]`);
    await expect(row).toHaveAttribute('data-selectable', 'true');
    await row.getByTestId('import-target-start').click();
    await expect(page).toHaveURL(/\/projects\/import\/[0-9a-f-]{36}$/);
    const importId = page.url().split('/').pop()!;
    await expectStatus(page, 1, 'done');
    await expect(step(page, 2)).toHaveAttribute('data-open', 'true');
    for (const n of [4, 5, 6, 7]) await expect(step(page, n)).toHaveAttribute('data-code', 'needs_board');
    await checkpoint(page, info, '01-started');

    // 第 2 步：評估逐項列出、顯示測試工具
    await step(page, 2).getByTestId('import-assess-run').click();
    await expectStatus(page, 2, 'done');
    await step(page, 2).getByTestId('import-step-2-toggle').click();   // 回頭看已完成的步驟
    await expect(step(page, 2).getByTestId('import-assess-item')).toHaveCount(6);
    await expect(step(page, 2).getByTestId('import-test-tool')).toContainText('偵測到的測試工具');
    await checkpoint(page, info, '02-assessed');

    // 重新整理 → 從後端狀態接續，展開第 3 步
    await page.reload();
    await expectStatus(page, 2, 'done');
    await expect(step(page, 3)).toHaveAttribute('data-open', 'true');

    // 第 3 步：建新看板（先確認）
    const boardName = `I7-101-${Date.now()}`;
    await step(page, 3).getByTestId('import-board-name').fill(boardName);
    await step(page, 3).getByTestId('import-board-submit').click();
    await expect(step(page, 3).getByTestId('import-board-confirm')).toContainText(boardName);
    await step(page, 3).getByTestId('import-board-confirm-yes').click();
    await expectStatus(page, 3, 'done');
    const afterBoard = await importer.ok<Imp>(`/imports/${importId}`);
    expect(afterBoard.project_id).toMatch(/^[0-9a-f-]{36}$/);
    const projectId = afterBoard.project_id!;
    // 重跑第 3 步不會再建一次（I7-002）
    const again = await importer.call<Imp>('PUT', `/imports/${importId}/board`, { data: { mode: 'create', name: boardName }, idempotent: true });
    expect(again.status).toBe(200);
    expect(again.body.project_id).toBe(projectId);
    expect(dbCount('select count(*)::int as n from engine.projects where creation_key = $1', [`import:${importId}`])).toBe(1);

    // 第 4 步：綁 repo
    await page.reload();
    await expect(step(page, 4)).toHaveAttribute('data-open', 'true');
    await step(page, 4).getByTestId('import-bind-repo').click();
    await expectStatus(page, 4, 'done');

    // 第 5 步：授權（只增不減，畫面講明）
    await expect(step(page, 5), 'the next step opens by itself').toHaveAttribute('data-open', 'true');
    await expect(step(page, 5).getByTestId('import-grants-additive')).toContainText('不會移除任何人');
    await step(page, 5).getByTestId('import-grant-username').fill(env().CC_VIEWER_USERNAME);
    await step(page, 5).getByTestId('import-grant-role').selectOption('viewer');
    await step(page, 5).getByTestId('import-grants-submit').click();
    await expect(step(page, 5).getByTestId('import-grants-confirm')).toContainText(env().CC_VIEWER_USERNAME);
    await step(page, 5).getByTestId('import-grants-confirm-yes').click();
    await expectStatus(page, 5, 'done');

    // 第 6 步：outsider 不是 fleet_admin → 只看到要轉給管理員的網址
    await expect(step(page, 6)).toHaveAttribute('data-open', 'true');
    await expect(step(page, 6)).toHaveAttribute('data-code', 'needs_fleet_admin');
    await expect(step(page, 6).getByTestId('import-agents-need-admin')).toContainText('需要 fleet 管理員完成這一步');
    await expect(step(page, 6).getByTestId('import-agent-check')).toHaveCount(0);
    const share = await step(page, 6).getByTestId('import-share-url').inputValue();
    expect(share).toBe(`${engineUrl()}/projects/import/${importId}`);
    await checkpoint(page, info, '03-needs-fleet-admin');

    // operator（fleet_admin，非發起人）打開網址：只有第 6 步與專案名稱
    const ctx = await browser.newContext();
    const adminPage = await ctx.newPage();
    try {
      await webLogin(adminPage, 'operator');
      await adminPage.goto(share);
      await expect(adminPage.getByTestId('import-page')).toHaveAttribute('data-view', 'fleet_admin');
      await expect(adminPage.getByTestId('import-project-name')).toHaveText(boardName);
      for (const n of [1, 2, 3, 4, 5, 7]) await expect(adminPage.getByTestId(`import-step-${n}`)).toHaveCount(0);
      await expect(adminPage.getByText('cc-sandbox/app2')).toHaveCount(0);
      const option = adminPage.locator(`[data-testid="import-agent-option"][data-agent-id="${agent.agentId}"]`);
      await option.getByTestId('import-agent-check').check();
      await adminPage.getByTestId('import-agents-submit').click();
      await adminPage.getByTestId('import-agents-confirm-yes').click();
      await expect(adminPage.getByTestId('import-step-6')).toHaveAttribute('data-status', 'done');
      await expect(adminPage.locator(`[data-testid="import-agents-assigned-row"][data-agent-id="${agent.agentId}"]`)).toBeVisible();
      await checkpoint(adminPage, info, '04-fleet-admin-assigned');
    } finally {
      await ctx.close();
    }

    // outsider 重新整理：第 6 步完成，第 7 步展開 → 我自己寫
    await page.reload();
    await expectStatus(page, 6, 'done');
    await expect(step(page, 7)).toHaveAttribute('data-open', 'true');
    await step(page, 7).getByTestId('import-spec-self').click();
    await step(page, 7).getByTestId('import-spec-self-confirm-yes').click();
    await expectStatus(page, 7, 'done');

    // 完成畫面
    await expect(page.getByTestId('import-complete')).toBeVisible();
    await expect(page.getByTestId('import-complete-item')).toHaveCount(7);
    await checkpoint(page, info, '05-complete');
    await page.setViewportSize({ width: 1024, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'no horizontal page scroll @1024')
      .toBeLessThanOrEqual(0);
    await page.getByTestId('import-open-specs').click();
    await expect(page).toHaveURL(new RegExp(`/projects/${projectId}/specs$`));

    // API：完成、repo 已綁、授權與 agent 生效
    const final = await importer.ok<Imp>(`/imports/${importId}`);
    expect(final.complete).toBe(true);
    expect(final.steps.find((x) => x.key === 'grants')?.grants).toContainEqual({ username: env().CC_VIEWER_USERNAME, role: 'viewer' });
    expect(final.steps.find((x) => x.key === 'agents')?.assigned_agents?.map((a) => a.id)).toContain(agent.agentId);
    const repo = await importer.ok<{ repo_binding: string }>(`/projects/${projectId}/repository`);
    expect(repo.repo_binding).toBe('gitlab');
  } finally {
    engineAdmin('agent-state', '--agent-id', agent.agentId, '--state', 'disabled');
    restore.forEach((r) => r());
  }
});
