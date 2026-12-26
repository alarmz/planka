// PM2-004 任務頁：載入更多與 200 筆上限 (PM-2 R7; extension case, not in the frozen catalog: dev regression).
// Given 一個專案有 205 個任務
// When operator 打開任務頁，按「載入更多」，等一次自動更新，再按到 200 筆
// Then 一次多 50 筆、沒有重複的列、「已顯示 N / 205」正確；自動更新後清單不縮回 50 筆（更新用 limit=已載入數 一次重抓）；
//      150 → 200 那次請求失敗時仍是 150 筆與「載入更多」，不顯示縮小範圍的提示（FIX-W5，review PM-R5 #2）；
//      到 200 筆時不再有「載入更多」，顯示「還有 5 個，請用篩選縮小範圍」
import { test, expect, checkpoint } from '../support/fixtures';
import { draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import type { Page, Route } from '@playwright/test';

const TOTAL = 205;
const rowIds = (page: Page) => page.getByTestId('task-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-task-id')!));
const refresh = (page: Page, limit: number) => page.waitForResponse((r) => r.url().includes('/api/v1/tasks?') && r.url().includes(`limit=${limit}`)
  && r.status() === 200, { timeout: 20_000 });

test('PM2-004 | 任務頁：載入更多', {
  annotation: [{ type: 'case_id', description: 'PM2-004' }, { type: 'requirement_id', description: 'PM2-R7' }],
}, async ({ page, request, consoleGuard }, info) => {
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

  // FIX-W5 (review PM-R5 #2): the 150 → 200 request fails. 150 rows are still on screen, so this is not the 200-row cap:
  // no 「請用篩選縮小範圍」, the count stays 150 and 「載入更多」 can be pressed again.
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 503/, 'the test answers the limit=200 request with 503 on purpose');
  let failing = true;
  await page.route('**/api/v1/tasks?**', (route: Route) => (failing && route.request().url().includes('limit=200')
    ? route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'unavailable', message: 'test: injected failure' }) })
    : route.continue()));
  const failed = page.waitForResponse((r) => r.url().includes('/api/v1/tasks?') && r.url().includes('limit=200') && r.status() === 503);
  await more.click();
  await failed;
  await expect(page.getByTestId('error-banner'), 'the list is kept and the shared warning shows').toBeVisible();
  await expect(page.getByTestId('task-row')).toHaveCount(150);
  await expect(shown).toHaveText(`已顯示 150 / ${TOTAL}`);
  await expect(page.getByTestId('tasks-narrow'), 'the cap was not reached: the last page just failed').toHaveCount(0);
  await expect(more).toBeEnabled();
  await expect(more).toHaveText('載入更多');
  await checkpoint(page, info, '02-last-page-failed');
  await page.waitForTimeout(500); // past a refresh that may be on its way, so the next limit=200 request is the button's
  const again = page.waitForRequest((r) => r.url().includes('/api/v1/tasks?') && r.url().includes('limit=200'), { timeout: 2_000 });
  await more.click();
  await again; // pressing it again asks again at once
  failing = false;

  await expect(page.getByTestId('task-row'), 'the next refresh loads the last page').toHaveCount(200, { timeout: 15_000 });
  await expect(shown).toHaveText(`已顯示 200 / ${TOTAL}`);
  expect(new Set(await rowIds(page)).size, 'no row twice at 200').toBe(200);
  await expect(more, 'no more pages past 200').toHaveCount(0);
  await expect(page.getByTestId('tasks-narrow')).toHaveText(`還有 ${TOTAL - 200} 個，請用篩選縮小範圍`);
  await checkpoint(page, info, '03-200');
});
