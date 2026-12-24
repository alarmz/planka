// PM2-009 任務頁：篩選選項載入失敗可以重試；權限被撤銷後不再顯示舊的專案名稱 (PM-2 R2; README 權限規則、UX 規則 1; review
// PM-R5 #4 → FIX-W5; extension case, not in the frozen catalog: dev regression).
// Given operator 有兩個專案的權限，各有一個任務
// When 第一次打開任務頁時專案與 Agent 的選項都載入失敗（測試攔截 GET /projects、GET /agents 回 503），打開「＋篩選 → 專案」後按「重試」；
//      之後篩選專案乙（chip 顯示乙的名稱），管理者撤銷 operator 在專案乙的權限，operator 再打開「＋篩選 → 專案」
// Then 失敗時選單說明「選項載入失敗」並有「重試」，不是「沒有可選的項目」；重試後兩個專案都能選；
//      撤權後再打開選單，專案乙不在選項裡，chip 也不再顯示它的名稱
import { test, expect, checkpoint } from '../support/fixtures';
import { draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { revoke } from '../support/s3';
import type { Page, Route } from '@playwright/test';

const fail = (route: Route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'unavailable', message: 'test: injected failure' }) });
const option = (page: Page, value: string) => page.locator(`[data-testid=filter-option][data-value="${value}"]`);
const field = (page: Page, key: string) => page.locator(`[data-testid=filter-field][data-field="${key}"]`);
const lists = (url: URL) => /\/api\/v1\/(projects|agents)$/.test(url.pathname); // the two lists of choices, not /projects/{id}/…

test('PM2-009 | 任務頁：篩選選項的重試與撤權後的名稱', {
  annotation: [{ type: 'case_id', description: 'PM2-009' }, { type: 'requirement_id', description: 'PM2-R2' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(300_000);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 503/, 'the test answers GET /projects and /agents with 503 on purpose');
  const label = `PM2-009-${Date.now()}`;
  const a = await seedBoard(request, `${label}-甲`);
  const b = await seedBoard(request, `${label}-乙`);
  const op = await engineLogin(request, 'operator');
  await draftTask(op, a.projectId, `${label} 甲的任務`);
  await draftTask(op, b.projectId, `${label} 乙的任務`);

  // the choices fail to load the first time
  let failing = true;
  await page.route(lists, (route: Route) => (failing ? fail(route) : route.continue()));
  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/tasks`);
  await expect(page.getByTestId('task-row').first(), 'the list itself loads').toBeVisible();
  await page.getByTestId('filter-menu').click();
  await field(page, 'project_id').click();
  const error = page.getByTestId('filter-options-error');
  await expect(error).toBeVisible();
  await expect(error).toContainText('選項載入失敗');
  await expect(page.getByTestId('filter-menu-panel'), 'a failure is not "nothing to choose"').not.toContainText('沒有可選的項目');
  await expect(option(page, a.projectId)).toHaveCount(0);
  await checkpoint(page, info, '01-options-failed');

  // 重試 loads them; the keyboard stays inside the menu
  failing = false;
  await page.getByTestId('filter-options-retry').click();
  await expect(option(page, a.projectId)).toBeVisible();
  await expect(option(page, b.projectId)).toBeVisible();
  await expect(error).toHaveCount(0);
  expect(await page.evaluate(() => document.activeElement?.closest('[data-testid=filter-menu-panel]') !== null),
    'the focus is still in the menu after the retry button went away').toBe(true);

  // the Agent choices recovered too (未指定 is always there; the failure note is gone)
  await page.getByTestId('filter-back').click();
  await field(page, 'agent_id').click();
  await expect(option(page, 'none')).toBeVisible();
  await expect(error).toHaveCount(0);
  await page.getByTestId('filter-back').click();

  // filter project 乙: the chip reads its name
  await field(page, 'project_id').click();
  const nameB = (await option(page, b.projectId).locator('xpath=..').innerText()).trim();
  expect(nameB.length, 'project 乙 has a name').toBeGreaterThan(0);
  await option(page, b.projectId).check();
  await page.keyboard.press('Escape');
  const chip = page.locator('[data-testid=filter-chip][data-field=project_id]');
  await expect(chip).toContainText(nameB);
  await expect(page.getByTestId('task-row')).toHaveCount(1);

  // the grant is revoked; the tasks of 乙 leave the list with the next refresh
  revoke('operator', b.projectId);
  await expect(page.getByTestId('tasks-empty')).toBeVisible({ timeout: 15_000 });

  // opening the menu again reads the choices again: 乙 is gone from the menu and its name from the chip
  await page.getByTestId('filter-menu').click();
  await field(page, 'project_id').click();
  await expect(option(page, a.projectId)).toBeVisible();
  await expect(option(page, b.projectId), 'a project without a grant is not offered').toHaveCount(0);
  await expect(page.getByTestId('filter-menu-panel')).not.toContainText(nameB);
  await expect(chip, 'the chip no longer shows the name of a project the user may not see').not.toContainText(nameB);
  await checkpoint(page, info, '02-revoked');
});
