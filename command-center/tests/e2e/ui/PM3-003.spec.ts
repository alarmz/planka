// PM3-003 任務頁看板的三種狀態：載入失敗與重試、更新失敗保留看板、沒有符合的任務、只篩選已取消 (PM-3 R4, R5；README UX 規則
// 1、7; extension case, not in the frozen catalog: dev regression).
// Given 一個專案有兩個草稿任務
// When 第一次載入看板就失敗（測試攔截 GET /tasks 回 503），按「重試」；之後更新又失敗一次；
//      篩選到沒有結果，按「清除篩選」；再把篩選設成只有「已取消」
// Then 第一次失敗顯示錯誤說明與「重試」，重試後看板出現；已有資料時更新失敗：看板保留並出現共用警告，恢復後警告消失；
//      沒有結果時顯示「沒有符合的任務」與「清除篩選」，按了恢復；只篩選已取消時說明看板不顯示已取消的任務，
//      「改用清單檢視」會帶著同樣的篩選切到清單
import { test, expect, checkpoint } from '../support/fixtures';
import { draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import type { Route } from '@playwright/test';

const TASKS_API = '**/api/v1/tasks?**';
const fail = (route: Route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'unavailable', message: 'test: injected failure' }) });

test('PM3-003 | 看板：錯誤與重試、空白、只篩選已取消', {
  annotation: [{ type: 'case_id', description: 'PM3-003' }, { type: 'requirement_id', description: 'PM3-R4' },
    { type: 'requirement_id', description: 'PM3-R5' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(180_000);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 503/, 'the test answers GET /tasks with 503 on purpose');
  const label = `PM3-003-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  await draftTask(op, seeded.projectId, `${label} 草稿一`);
  await draftTask(op, seeded.projectId, `${label} 草稿二`);
  const base = `${engineUrl()}/tasks?layout=board&project_id=${seeded.projectId}`;

  // the very first load fails
  let failing = true;
  await page.route(TASKS_API, (route: Route) => (failing ? fail(route) : route.continue()));
  await webLogin(page, 'operator');
  await page.goto(base);
  const error = page.getByTestId('tasks-error');
  await expect(error).toContainText('任務載入失敗');
  await expect(page.getByTestId('board')).toHaveCount(0);
  await expect(page.getByTestId('tasks-toolbar'), 'the toolbar stays usable').toBeVisible();
  await checkpoint(page, info, '01-first-load-failed');
  failing = false;
  await error.getByRole('button', { name: '重試' }).click();
  await expect(page.getByTestId('board-card')).toHaveCount(2);
  await expect(error).toHaveCount(0);
  await expect(page.locator('[data-testid=board-column][data-stage=planning]')).toHaveAttribute('data-count', '2');

  // a refresh fails while there is data: the board stays, the shared warning shows, and clears afterwards
  failing = true;
  await expect(page.getByTestId('error-banner')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('board-card'), 'the board is kept').toHaveCount(2);
  failing = false;
  await expect(page.getByTestId('error-banner')).toHaveCount(0, { timeout: 15_000 });

  // nothing matches
  await page.goto(`${base}&state=MERGE_PENDING`);
  const empty = page.getByTestId('tasks-empty');
  await expect(empty).toContainText('沒有符合的任務');
  await expect(page.getByTestId('board')).toHaveCount(0);
  await checkpoint(page, info, '02-empty');
  await empty.getByRole('button', { name: '清除篩選' }).click();
  await expect(page).not.toHaveURL(/state=|project_id=/);
  await expect(page).toHaveURL(/layout=board/);
  await expect(page.getByTestId('board'), 'still the board, now unfiltered').toBeVisible();

  // only cancelled states are asked for: the board says it does not show them and offers the list
  await page.goto(`${base}&state=CANCELED`);
  await expect(page.getByTestId('board-hidden-note')).toContainText('已取消的任務不在看板上顯示');
  await expect(page.getByTestId('board-card')).toHaveCount(0);
  await page.getByTestId('board-to-list').click();
  await expect(page).toHaveURL(`${engineUrl()}/tasks?project_id=${seeded.projectId}&state=CANCELED`);
  await expect(page.locator('[data-testid=filter-chip][data-field=state]')).toContainText('狀態：已取消');
});
