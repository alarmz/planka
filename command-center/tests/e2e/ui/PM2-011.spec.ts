// PM2-011 任務頁：欄位偏好是每個登入帳號自己的 (PM-2 R6「每個使用者自己的偏好」; review PM-R5 #6 → FIX-W5; extension case, not in
// the frozen catalog: dev regression).
// Given operator 與 owner 都有同一個專案的權限，兩人輪流用同一個瀏覽器
// When operator 關掉「優先度」欄後換 owner 登入；owner 關掉「Agent」欄後再換回 operator 登入
// Then owner 看到的是預設的四欄（不沿用 operator 的選擇）；換回 operator 後仍是「優先度」關、「Agent」開（沒有被 owner 蓋掉）；
//      再換回 owner 仍是「Agent」關、「優先度」開
import { test, expect, checkpoint } from '../support/fixtures';
import { draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { grant } from '../support/s3';
import type { Page } from '@playwright/test';

const shownColumns = (page: Page) => page.getByTestId('task-col').evaluateAll((els) => els.map((e) => e.getAttribute('data-col')));

test('PM2-011 | 任務頁：欄位偏好依登入帳號分開', {
  annotation: [{ type: 'case_id', description: 'PM2-011' }, { type: 'requirement_id', description: 'PM2-R6' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const label = `PM2-011-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  grant('owner', seeded.projectId);
  const op = await engineLogin(request, 'operator');
  await draftTask(op, seeded.projectId, `${label} 任務`);
  const url = `${engineUrl()}/tasks?project_id=${seeded.projectId}`;
  const open = async (role: 'operator' | 'owner') => {
    await webLogin(page, role);
    await page.goto(url);
    await expect(page.getByTestId('task-row')).toHaveCount(1);
  };
  const turnOff = async (column: string) => {
    await page.getByTestId('tasks-columns').click();
    await page.locator(`[data-testid=column-option][data-value="${column}"]`).uncheck();
    await page.keyboard.press('Escape');
  };

  await open('operator');
  expect(await shownColumns(page)).toEqual(['project', 'agent', 'priority', 'updated_at']);
  await turnOff('priority');
  expect(await shownColumns(page)).toEqual(['project', 'agent', 'updated_at']);

  await open('owner'); // same browser, same localStorage
  expect(await shownColumns(page), 'the owner starts from the default columns, not from the operator\'s choice')
    .toEqual(['project', 'agent', 'priority', 'updated_at']);
  await turnOff('agent');
  expect(await shownColumns(page)).toEqual(['project', 'priority', 'updated_at']);
  await checkpoint(page, info, '01-owner');

  await open('operator');
  expect(await shownColumns(page), 'the operator\'s own choice is still there and was not overwritten').toEqual(['project', 'agent', 'updated_at']);
  await checkpoint(page, info, '02-operator-again');

  await open('owner');
  expect(await shownColumns(page)).toEqual(['project', 'priority', 'updated_at']);
});
