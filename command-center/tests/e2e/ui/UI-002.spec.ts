// UI-002 全站畫面巡檢：版面不溢出、每頁看得出是哪個專案、狀態用中文、操作區排版合理
// (user request 2026-12-16 「走過所有的UI 看看哪裡有問題排版或是layout 怪異不合邏輯的地方」; extension case, not in the frozen
// catalog: dev regression).
// Given 一個有規格、依賴與受阻任務的專案，以及已登錄的測試案例
// When 以 operator／owner 走過每一頁，視窗寬 1440 與 1024
// Then 頁面不出現水平捲動；專案子頁有麵包屑顯示專案名；專案列表有各專案入口；狀態不顯示原始英文代碼；
//      任務操作區在任務標題之後且有內距；受阻原因顯示前置任務名稱；排空按鈕不是主要按鈕；核准理由輸入框夠寬
import { test, expect, checkpoint } from '../support/fixtures';
import { engineAdmin, engineLogin, engineUrl, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import { command, registerFleetAgent, tmpDir } from '../support/s2';
import { approvedDag, createSpec, grant, saveRevision, type Proposal } from '../support/s3';
import { importCatalog, importRun, officialRuns, verifiesClean } from '../support/s5';
import { request as pwRequest, type Page } from '@playwright/test';

const PROPOSAL: Proposal = { tasks: [
  { key: 'A', title: 'UI-002 前置任務', capability: 'dev', priority: 1, requirement_ids: ['REQ-1'], depends_on: [] },
  { key: 'B', title: 'UI-002 後續任務', capability: 'dev', priority: 2, requirement_ids: ['REQ-2'], depends_on: ['A'] },
  { key: 'C', title: 'UI-002 第三步', capability: 'dev', priority: 2, requirement_ids: ['REQ-3'], depends_on: ['B'] },
  { key: 'D', title: 'UI-002 第四步', capability: 'dev', priority: 2, requirement_ids: ['REQ-4'], depends_on: ['C'] },
  { key: 'E', title: 'UI-002 第五步', capability: 'dev', priority: 2, requirement_ids: ['REQ-5'], depends_on: ['D'] },
] }; // a five-step chain: an unordered table lists it in dependency order by chance only 1 time in 120
const RAW_STATES = /^(idle|busy|online|offline|draining|disabled|REGISTERED|PLANNED|DEPRECATED)$/;

async function noHorizontalScroll(page: Page, what: string) {
  for (const width of [1440, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    await page.waitForTimeout(300);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect.soft(over, `${what} @${width}px: no horizontal page scroll`).toBeLessThanOrEqual(0);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}
async function padding(page: Page, testId: string) {
  return page.getByTestId(testId).evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));
}

test('UI-002 | 全站畫面巡檢', {
  annotation: [{ type: 'case_id', description: 'UI-002' }, { type: 'requirement_id', description: 'USER-GUIDE' }],
}, async ({ page, request, browser }, info) => {
  test.setTimeout(300_000);
  const seeded = await seedBoard(request, `UI-002-${Date.now()}`);
  grant('operator', seeded.projectId);
  grant('owner', seeded.projectId);
  engineAdmin('repo-bind', '--project-id', seeded.projectId);
  const op = await engineLogin(request, 'operator');
  const owner = await engineLogin(await pwRequest.newContext(), 'owner');
  const { spec, tasks } = await approvedDag(op, owner, seeded.projectId, 'UI-002 規格', PROPOSAL);
  for (const t of [tasks.A, tasks.B]) expect((await command(op, t.id, 'ready')).status).toBe(200);
  const draft = await createSpec(op, seeded.projectId, 'UI-002 待核准規格');
  await saveRevision(op, draft.id, { content_markdown: '# 待核准\n\n內容。', proposal: PROPOSAL });
  importCatalog();
  registerFleetAgent(tmpDir('ui-002'), 'claude-ai01', [seeded.projectId], ['dev']); // an agent this project can see (not started)
  const c1 = officialRuns().filter((r) => r.manifest.results.some((x) => x.case_id === 'C1-001')).reverse().find(verifiesClean);
  expect(c1, 'precondition: a signed run with C1-001 (BLOCKED otherwise)').toBeTruthy();
  importRun(c1!.dir, seeded.projectId);

  await webLogin(page, 'operator');
  const name = (await op.ok<{ items: { id: string; name: string }[] }>('/projects')).items.find((p) => p.id === seeded.projectId)!.name;
  expect(name, 'the project has a name').toBeTruthy();
  const pages: [string, string, boolean][] = [ // [what, url, is a project sub-page]
    ['總覽', `${engineUrl()}/`, false],
    ['專案', `${engineUrl()}/projects`, false],
    ['依賴圖', `${engineUrl()}/projects/${seeded.projectId}/graph`, true],
    ['規格列表', `${engineUrl()}/projects/${seeded.projectId}/specs`, true],
    ['規格', `${engineUrl()}/specs/${spec.id}`, true],
    ['任務', taskPageUrl(seeded.projectId, tasks.B.id), true],
    ['Agent 群組', `${engineUrl()}/agents`, false],
    ['測試中心', `${engineUrl()}/tests`, false],
    ['測試案例', `${engineUrl()}/tests/cases/C1-001`, false],
  ];
  for (const [what, url, sub] of pages) {
    await page.goto(url);
    await page.waitForTimeout(1500);
    await noHorizontalScroll(page, what);
    if (sub) {
      const crumb = page.getByTestId('crumb');
      await expect.soft(crumb, `${what}: breadcrumb names the project`).toContainText(name);
      await expect.soft(crumb.getByRole('link').first(), `${what}: breadcrumb links back`).toBeVisible();
    }
  }

  // 依賴圖的表格檢視：前置任務排在依賴它的任務前面（和圖由左到右的順序一致）
  await page.goto(`${engineUrl()}/projects/${seeded.projectId}/graph`);
  await expect(page.getByTestId('graph-row')).toHaveCount(5);
  const rowOrder = await page.getByTestId('graph-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-task-id')));
  expect.soft(rowOrder, 'graph table lists prerequisites first').toEqual(['A', 'B', 'C', 'D', 'E'].map((k) => tasks[k].id));

  // 專案列表：每個專案都有依賴圖、規格、Repository 的入口（總覽已有，專案頁沒有）
  await page.goto(`${engineUrl()}/projects`);
  const row = page.getByTestId('project-row').filter({ hasText: name });
  await expect.soft(row.getByTestId('project-links').getByRole('link'), 'project list: links to graph / specs / repository').toHaveCount(3);

  // 總覽 Agent 表與測試中心：狀態不顯示原始英文代碼
  await page.goto(`${engineUrl()}/`);
  await expect(page.getByTestId('overview-agent').first()).toBeVisible();
  const agentStates = (await page.getByTestId('overview-agent').locator('td:nth-child(2)').allInnerTexts()).map((x) => x.trim());
  expect.soft([...new Set(agentStates.filter((x) => RAW_STATES.test(x)))], 'overview agent state is labelled in zh-TW').toEqual([]);
  await page.goto(`${engineUrl()}/tests`);
  await expect(page.getByTestId('case-table')).toBeVisible();
  const caseStates = (await page.getByTestId('case-table').locator('td:nth-child(5)').allInnerTexts()).map((x) => x.trim());
  expect.soft([...new Set(caseStates.filter((x) => RAW_STATES.test(x)))], 'test case status is labelled in zh-TW').toEqual([]);

  // 任務頁：先看到任務是什麼，再看到操作；操作區有內距；受阻原因寫前置任務名稱
  await page.goto(taskPageUrl(seeded.projectId, tasks.B.id));
  await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'BLOCKED');
  await expect(page.getByTestId('task-controls'), 'an operator gets the task controls').toBeVisible();
  const order = await page.evaluate(() => {
    const head = document.querySelector('[data-testid="task-head"]');
    const ctl = document.querySelector('[data-testid="task-controls"]');
    return head && ctl ? head.compareDocumentPosition(ctl) & Node.DOCUMENT_POSITION_FOLLOWING : -1;
  });
  expect.soft(order, 'task controls come after the task header').toBeGreaterThan(0);
  if (order !== -1) expect.soft(await padding(page, 'task-controls'), 'task controls have inner padding').toBeGreaterThanOrEqual(8);
  await expect.soft(page.getByTestId('block-reasons'), 'block reason names the prerequisite').toContainText(String(tasks.A.title));
  await checkpoint(page, info, '01-task-page');

  // Agent 群組：排空是會影響派工的操作，不用主要（藍底）按鈕
  await page.goto(`${engineUrl()}/agents`);
  const drain = page.getByTestId('agent-drain').first();
  await expect.soft(drain, 'drain is a secondary button').toHaveClass(/secondary/);

  // 測試案例頁：重跑區塊有內距
  await page.goto(`${engineUrl()}/tests/cases/C1-001`);
  await expect(page.getByTestId('rerun')).toBeVisible();
  expect.soft(await padding(page, 'rerun'), 'rerun card has inner padding').toBeGreaterThanOrEqual(8);

  // owner：核准理由輸入框夠寬（不會把理由截斷）；Repository 頁有麵包屑
  const ownerPage = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
  await webLogin(ownerPage, 'owner');
  await ownerPage.goto(`${engineUrl()}/specs/${draft.id}`);
  await expect(ownerPage.getByTestId('approve-reason')).toBeVisible();
  const w = await ownerPage.getByTestId('approve-reason').evaluate((el) => el.getBoundingClientRect().width);
  expect.soft(w, 'approve reason input is wide enough').toBeGreaterThanOrEqual(300);
  await ownerPage.goto(`${engineUrl()}/projects/${seeded.projectId}/repository`);
  await ownerPage.waitForTimeout(1500);
  await noHorizontalScroll(ownerPage, 'Repository');
  await expect.soft(ownerPage.getByTestId('crumb'), 'Repository: breadcrumb names the project').toContainText(name);
  await ownerPage.close();
});
