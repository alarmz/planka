// PM4-013 窄視窗的看板：檢視清單預設收合 (PM-3 R10; README UX 規則「1024px 不橫向捲動」; review PM-RX1 #6 → FIX-X2;
// extension case, not in the frozen catalog: dev regression).
// Given operator 第一次使用（瀏覽器沒有記住收合或展開的選擇），有一個名稱很長（60 個字）的自己的 view；專案有一個草稿任務
// When 在 1279px 與 1280px 寬的視窗開看板；在 1024px 切換清單與看板；在 1024px 的看板手動展開側欄後重新整理
// Then 沒有選擇過時：看板在小於 1280px 收合側欄、1280px 以上展開，清單一律展開；
//      手動展開後照使用者的選擇（重新整理、換檢視方式都維持展開）；
//      1024px 時不論收合或展開、清單或看板，頁面都沒有橫向捲動，側欄不超出視窗
import { test, expect, checkpoint } from '../support/fixtures';
import { brief, draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import type { Page } from '@playwright/test';

const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
const sidebar = (page: Page) => page.getByTestId('view-sidebar');
async function width(page: Page, w: number) {
  await page.setViewportSize({ width: w, height: 900 });
  await page.waitForTimeout(300);
}

test('PM4-013 | 檢視清單：窄視窗的看板預設收合，手動展開優先，1024px 不橫向捲動', {
  annotation: [{ type: 'case_id', description: 'PM4-013' }, { type: 'requirement_id', description: 'PM3-R10' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const label = `PM4-013-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  await draftTask(op, seeded.projectId, `${label} 任務`);
  const long = `${label} ${'很長的檢視名稱'.repeat(8)}`.slice(0, 60);
  const made = await op.post<{ id: string }>('/views', { name: long, query: `state=DRAFT&project_id=${seeded.projectId}` });
  expect(made.status, `create view: HTTP ${made.status} ${brief(made.body)}`).toBe(201);
  const id = made.body.id;
  const board = `${engineUrl()}/tasks?layout=board&project_id=${seeded.projectId}`;
  try {
    await webLogin(page, 'operator');
    await page.evaluate(() => window.localStorage.removeItem('cc.pm.views.collapsed')); // no choice made yet

    // 邊界：1279 收合、1280 展開
    await width(page, 1279);
    await page.goto(board);
    await expect(page.getByTestId('tasks-board')).toBeVisible();
    await expect(sidebar(page), 'a board under 1280px: collapsed from the first paint on').toHaveAttribute('data-collapsed', 'true');
    await expect(page.getByTestId('view-item')).toHaveCount(0);
    await width(page, 1280);
    await expect(sidebar(page), 'at 1280px there is room').toHaveAttribute('data-collapsed', 'false');
    await expect(page.locator(`[data-testid="view-item"][data-view-id="${id}"]`)).toBeVisible();

    // 1024：看板收合、清單展開，都不橫向捲動
    await width(page, 1024);
    await expect(sidebar(page)).toHaveAttribute('data-collapsed', 'true');
    expect(await overflow(page), 'board, collapsed @1024').toBeLessThanOrEqual(0);
    await checkpoint(page, info, '01-board-1024-collapsed');
    await page.getByTestId('view-sidebar-toggle').focus();
    await expect(page.getByTestId('view-sidebar-toggle'), 'the way to open it says so').toHaveAttribute('aria-expanded', 'false');
    await page.getByTestId('tasks-layout-list').click();
    await expect(sidebar(page), 'the list has room for the sidebar').toHaveAttribute('data-collapsed', 'false');
    await expect(page.locator(`[data-testid="view-item"][data-view-id="${id}"]`)).toBeVisible();
    expect(await overflow(page), 'list, expanded, a 60-character view name @1024').toBeLessThanOrEqual(0);
    const box = await sidebar(page).boundingBox();
    expect(box!.x, 'the sidebar is inside the window').toBeGreaterThanOrEqual(0);
    expect(box!.width, 'and keeps its width').toBeLessThanOrEqual(201);
    await checkpoint(page, info, '02-list-1024-expanded');
    await page.getByTestId('tasks-layout-board').click();
    await expect(sidebar(page), 'back on the board: collapsed again, nothing was chosen').toHaveAttribute('data-collapsed', 'true');
    expect(await page.evaluate(() => window.localStorage.getItem('cc.pm.views.collapsed')), 'the default is not stored as a choice').toBeNull();

    // 手動展開優先
    await page.getByTestId('view-sidebar-toggle').click();
    await expect(sidebar(page)).toHaveAttribute('data-collapsed', 'false');
    expect(await overflow(page), 'board, expanded by hand @1024').toBeLessThanOrEqual(0);
    await page.reload();
    await expect(page.getByTestId('tasks-board')).toBeVisible();
    await expect(sidebar(page), 'the choice is kept over a reload').toHaveAttribute('data-collapsed', 'false');
    expect(await overflow(page), 'board, expanded by hand, after a reload @1024').toBeLessThanOrEqual(0);
    await checkpoint(page, info, '03-board-1024-expanded-by-hand');
    await page.getByTestId('view-sidebar-toggle').click(); // and collapsed by hand stays collapsed on the list
    await page.getByTestId('tasks-layout-list').click();
    await expect(sidebar(page), 'collapsed by hand: also on the list').toHaveAttribute('data-collapsed', 'true');
    expect(await overflow(page), 'list, collapsed @1024').toBeLessThanOrEqual(0);
  } finally {
    await page.evaluate(() => window.localStorage.removeItem('cc.pm.views.collapsed')).catch(() => undefined);
    await op.call('DELETE', `/views/${id}`);
  }
});
