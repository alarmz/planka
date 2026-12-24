// PM2-004 任務頁：載入更多與 200 筆上限 (PM-2 R7; extension case, not in the frozen catalog: dev regression).
// Given 一個專案有 205 個任務
// When operator 打開任務頁，按「載入更多」，等一次自動更新，再按到 200 筆
// Then 一次多 50 筆、沒有重複的列、「已顯示 N / 205」正確；自動更新後清單不縮回 50 筆（更新用 limit=已載入數 一次重抓）；
//      到 200 筆時不再有「載入更多」，顯示「還有 5 個，請用篩選縮小範圍」
import { test, expect, checkpoint } from '../support/fixtures';
import { draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import type { Page } from '@playwright/test';

const TOTAL = 205;
const rowIds = (page: Page) => page.getByTestId('task-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-task-id')!));
const refresh = (page: Page, limit: number) => page.waitForResponse((r) => r.url().includes('/api/v1/tasks?') && r.url().includes(`limit=${limit}`)
  && r.status() === 200, { timeout: 20_000 });

test('PM2-004 | 任務頁：載入更多', {
  annotation: [{ type: 'case_id', description: 'PM2-004' }, { type: 'requirement_id', description: 'PM2-R7' }],
}, async ({ page, request }, info) => {
  test.setTimeout(600_000);
  const label = `PM2-004-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  for (let i = 1; i <= TOTAL; i++) await draftTask(op, seeded.projectId, `${label} 任務 ${String(i).padStart(3, '0')}`);

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/tasks?project_id=${seeded.projectId}`);
  const shown = page.getByTestId('tasks-shown');
  const more = page.getByTestId('tasks-more');
  await expect(page.getByTestId('tasks-total')).toHaveText(`共 ${TOTAL} 個任務`);
  await expect(page.getByTestId('task-row')).toHaveCount(50);
  await expect(shown).toHaveText(`已顯示 50 / ${TOTAL}`);
  await expect(page.locator('[data-testid=task-group][data-group-key=DRAFT]'), 'the header counts the whole result, not the loaded rows')
    .toHaveAttribute('data-count', String(TOTAL));
  const first = await rowIds(page);

  await more.click();
  await expect(page.getByTestId('task-row')).toHaveCount(100);
  await expect(shown).toHaveText(`已顯示 100 / ${TOTAL}`);
  const second = await rowIds(page);
  expect(new Set(second).size, 'no row twice').toBe(100);
  expect(second.slice(0, 50), 'the first 50 stay where they were').toEqual(first);
  await checkpoint(page, info, '01-100');

  // two automatic refreshes later the list is still 100 rows, re-read in one request
  await refresh(page, 100);
  await refresh(page, 100);
  await expect(page.getByTestId('task-row')).toHaveCount(100);
  await expect(shown).toHaveText(`已顯示 100 / ${TOTAL}`);

  await more.click();
  await expect(page.getByTestId('task-row')).toHaveCount(150);
  await more.click();
  await expect(page.getByTestId('task-row')).toHaveCount(200);
  await expect(shown).toHaveText(`已顯示 200 / ${TOTAL}`);
  expect(new Set(await rowIds(page)).size, 'no row twice at 200').toBe(200);
  await expect(more, 'no more pages past 200').toHaveCount(0);
  await expect(page.getByTestId('tasks-narrow')).toHaveText(`還有 ${TOTAL - 200} 個，請用篩選縮小範圍`);
  await checkpoint(page, info, '02-200');
});
