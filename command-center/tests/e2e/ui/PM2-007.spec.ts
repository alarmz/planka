// PM2-007 任務頁：換條件後查詢失敗，不把舊結果掛在新條件下 (PM-2 R2, R9; README UX 規則 1; review PM-R5 #2 → FIX-W5; extension
// case, not in the frozen catalog: dev regression).
// Given 一個專案有三個草稿任務，任務頁已經載入這三列
// When 加上「狀態：執行中」篩選，而這個新條件的查詢一直失敗（測試攔截含 state=RUNNING 的 GET /tasks 回 503）；之後按「重試」；
//      再從「沒有符合的任務」的畫面換到另一個也失敗的條件
// Then 新條件下不顯示舊的三列、舊的總數或舊的空白提示，而是錯誤說明與「重試」；chip 仍是新條件；
//      按「重試」會立刻送出請求（不是等下一次 5 秒更新），恢復後顯示新條件自己的結果
import { test, expect, checkpoint } from '../support/fixtures';
import { draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import type { Page, Route } from '@playwright/test';

const TASKS_API = '**/api/v1/tasks?**';
const fail = (route: Route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'unavailable', message: 'test: injected failure' }) });
const chip = (page: Page, field: string) => page.locator(`[data-testid=filter-chip][data-field="${field}"]`);

async function pick(page: Page, field: string, value: string) {
  await page.getByTestId('filter-menu').click();
  await page.locator(`[data-testid=filter-field][data-field="${field}"]`).click();
  await page.locator(`[data-testid=filter-option][data-value="${value}"]`).click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('filter-menu-panel')).toHaveCount(0);
}

test('PM2-007 | 任務頁：新條件查詢失敗時不沿用舊結果', {
  annotation: [{ type: 'case_id', description: 'PM2-007' }, { type: 'requirement_id', description: 'PM2-R2' },
    { type: 'requirement_id', description: 'PM2-R9' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(180_000);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 503/, 'the test answers some GET /tasks with 503 on purpose');
  const label = `PM2-007-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  for (const n of ['一', '二', '三']) await draftTask(op, seeded.projectId, `${label} 任務${n}`);

  let failing: RegExp | null = null; // requests whose address matches are answered 503
  await page.route(TASKS_API, (route: Route) => (failing?.test(route.request().url()) ? fail(route) : route.continue()));
  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/tasks?project_id=${seeded.projectId}`);
  await expect(page.getByTestId('task-row')).toHaveCount(3);
  await expect(page.getByTestId('tasks-total')).toHaveText('共 3 個任務');

  // the new conditions fail: no old rows, no old total under the new chip
  failing = /state=RUNNING/;
  await pick(page, 'state', 'RUNNING');
  const error = page.getByTestId('tasks-error');
  await expect(error).toBeVisible();
  await expect(error).toContainText('任務載入失敗');
  await expect(chip(page, 'state')).toContainText('狀態：執行中');
  await expect(page.getByTestId('task-row'), 'the draft rows belong to the previous conditions').toHaveCount(0);
  await expect(page.getByTestId('tasks-total')).toHaveCount(0);
  await expect(page.getByTestId('tasks-empty')).toHaveCount(0);
  await page.waitForTimeout(6_000); // one more automatic refresh fails too: still the error, never the old list
  await expect(error).toBeVisible();
  await expect(page.getByTestId('task-row')).toHaveCount(0);
  await checkpoint(page, info, '01-new-conditions-failed');

  // 重試 sends the request at once (well inside the 5 s refresh period) and the new conditions get their own result
  failing = null;
  await page.waitForTimeout(500); // let a refresh that is already on its way finish, so the next request is the button's
  const sent = page.waitForRequest((r) => r.url().includes('/api/v1/tasks?') && r.url().includes('state=RUNNING'), { timeout: 2_000 });
  await error.getByRole('button', { name: '重試' }).click();
  await sent;
  await expect(page.getByTestId('tasks-empty')).toContainText('沒有符合的任務');
  await expect(error).toHaveCount(0);
  await expect(page.getByTestId('tasks-total')).toHaveText('共 0 個任務');

  // from an empty result to failing conditions: the empty text is not reused either
  failing = /state=DRAFT/;
  await pick(page, 'state', 'DRAFT'); // 狀態：執行中、草稿
  await expect(error).toBeVisible();
  await expect(page.getByTestId('tasks-empty'), '「沒有符合的任務」 was the answer to the previous conditions').toHaveCount(0);
  await expect(chip(page, 'state')).toContainText('狀態：執行中、草稿');
  await checkpoint(page, info, '02-empty-not-reused');
  failing = null;
  await expect(page.getByTestId('task-row'), 'the automatic refresh recovers by itself').toHaveCount(3, { timeout: 15_000 });
  await expect(error).toHaveCount(0);
  await expect(page.getByTestId('tasks-total')).toHaveText('共 3 個任務');
});
