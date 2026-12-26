// PM2-005 任務頁：載入失敗與重試、更新失敗保留清單、即時更新不動捲動位置 (PM-2 R9, R12; README UX 規則 1、7; extension case, not
// in the frozen catalog: dev regression).
// Given 一個專案有 40 個草稿任務
// When 第一次載入任務清單就失敗（測試攔截 GET /tasks 回 503），按「重試」；之後更新又失敗一次；
//      再由 API 把其中一個任務送出核准（草稿 → 待核准），此時頁面已往下捲
// Then 第一次失敗顯示錯誤說明與「重試」，重試後清單出現；已有資料時更新失敗：清單保留並出現共用警告，恢復後警告消失；
//      任務的新狀態 10 秒內出現在清單，捲動位置不變
import { test, expect, checkpoint } from '../support/fixtures';
import { draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { command } from '../support/s2';
import type { Page, Route } from '@playwright/test';

const TASKS_API = '**/api/v1/tasks?**';
const fail = (route: Route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'unavailable', message: 'test: injected failure' }) });
const row = (page: Page, id: string) => page.locator(`[data-testid=task-row][data-task-id="${id}"]`);

test('PM2-005 | 任務頁：錯誤、重試與即時更新', {
  annotation: [{ type: 'case_id', description: 'PM2-005' }, { type: 'requirement_id', description: 'PM2-R9' },
    { type: 'requirement_id', description: 'PM2-R12' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(300_000);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 503/, 'the test answers GET /tasks with 503 on purpose (R9)');
  const label = `PM2-005-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const created: string[] = [];
  for (let i = 1; i <= 40; i++) created.push((await draftTask(op, seeded.projectId, `${label} 任務 ${String(i).padStart(2, '0')}`)).id);

  // R9: the very first load fails
  let failing = true; // one switch instead of un-routing: the page polls every 5 s and nothing may slip through in between
  await page.route(TASKS_API, (route: Route) => (failing ? fail(route) : route.continue()));
  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/tasks?project_id=${seeded.projectId}&group=none`);
  const error = page.getByTestId('tasks-error');
  await expect(error).toBeVisible();
  await expect(error).toContainText('任務載入失敗');
  await expect(error.getByRole('button', { name: '重試' })).toBeVisible();
  await expect(page.getByTestId('tasks-list')).toHaveCount(0);
  await expect(page.getByTestId('tasks-toolbar'), 'the toolbar stays usable').toBeVisible();
  await checkpoint(page, info, '01-first-load-failed');
  failing = false;
  await error.getByRole('button', { name: '重試' }).click();
  await expect(page.getByTestId('task-row')).toHaveCount(40);
  await expect(error).toHaveCount(0);

  // R9: a refresh fails while there is data → the list stays, the shared warning shows; it clears when refreshes work again
  failing = true;
  await expect(page.getByTestId('error-banner')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('task-row'), 'the list is kept').toHaveCount(40);
  await checkpoint(page, info, '02-refresh-failed');
  failing = false;
  await expect(page.getByTestId('error-banner')).toHaveCount(0, { timeout: 15_000 });
  await expect(page.getByTestId('task-row')).toHaveCount(40);

  // R12: another task changes state; the list shows it within 10 s and the page does not jump
  await page.setViewportSize({ width: 1440, height: 600 });
  await page.evaluate(() => window.scrollTo(0, 400));
  await page.waitForTimeout(300);
  const before = await page.evaluate(() => window.scrollY);
  expect(before, 'precondition: the page is scrolled').toBeGreaterThan(0);
  const target = created[20];
  await expect(row(page, target)).toHaveAttribute('data-state', 'DRAFT');
  expect((await command(op, target, 'submit')).status).toBe(200);
  await expect(row(page, target)).toHaveAttribute('data-state', 'WAIT_APPROVAL', { timeout: 10_000 });
  await expect(row(page, target).locator('.pill').first()).toHaveText('待核准');
  expect(await page.evaluate(() => window.scrollY), 'scroll position unchanged').toBe(before);
  await checkpoint(page, info, '03-live-update');
});
