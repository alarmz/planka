// PM4-009 在新分頁直接打開內建 view 的短連結 (PM-4 R8, R13; reviews PM-RX2 #1 and PM-RX1 #3 → FIX-X2; extension case, not in
// the frozen catalog: dev regression).
// Given 一個專案有一個草稿任務與一個已核准、等待放行（HOLD）的任務
// When operator 直接打開（整頁載入）「複製連結」會給的短連結 /tasks?view=builtin-hold；
//      另外直接打開格式不對的 id 且帶著非預設條件的連結 /tasks?view=abc&state=DONE
// Then 短連結：網址補成完整條件（state=HOLD）、左側「等待放行」是目前的 view、篩選 chip 是「暫停」、清單看得到 HOLD 的任務
//      而看不到草稿任務（網址、側欄、清單三者一致），按上一頁不會回到短連結；
//      格式不對的 id：顯示「這個檢視已不存在」，網址是 /tasks，清單是預設畫面（看得到草稿任務、沒有 DONE 的篩選）
import { test, expect, checkpoint } from '../support/fixtures';
import { approvedTask, draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import type { Page } from '@playwright/test';

const item = (page: Page, id: string) => page.locator(`[data-testid="view-item"][data-view-id="${id}"]`);
const row = (page: Page, taskId: string) => page.locator(`[data-testid="task-row"][data-task-id="${taskId}"]`);

test('PM4-009 | 冷開內建 view 的短連結：網址、側欄與清單是同一組條件', {
  annotation: [{ type: 'case_id', description: 'PM4-009' }, { type: 'requirement_id', description: 'PM4-R8' },
    { type: 'requirement_id', description: 'PM4-R13' }, { type: 'requirement_id', description: 'PM4-R9' }],
}, async ({ page, request }, info) => {
  test.setTimeout(240_000);
  const label = `PM4-009-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const draft = await draftTask(op, seeded.projectId, `${label} 草稿`);
  const hold = await approvedTask(op, seeded.projectId, `${label} 等待放行`);

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/inbox`); // a page before, so 「上一頁」 has somewhere to go
  await page.goto(`${engineUrl()}/tasks?view=builtin-hold`);
  await expect(page, 'the short link is completed').toHaveURL(/[?&]state=HOLD(&|$)/);
  const p = new URL(page.url()).searchParams;
  expect(p.get('view')).toBe('builtin-hold');
  expect(p.getAll('state')).toEqual(['HOLD']);
  await expect(item(page, 'builtin-hold')).toHaveAttribute('data-active', 'true');
  await expect(page.locator('[data-testid="filter-chip"][data-field="state"]'), 'the list is filtered like the address says').toBeVisible();
  await expect(page.getByTestId('tasks-total')).toBeVisible();
  await expect(row(page, hold.id), 'the task waiting for release').toBeVisible();
  await expect(row(page, draft.id), 'not the default screen: no draft').toHaveCount(0);
  const states = await page.getByTestId('task-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-state')));
  expect(new Set(states), 'only HOLD rows').toEqual(new Set(['HOLD']));
  await expect(page.getByTestId('view-modified')).toHaveCount(0);
  await expect(page.getByTestId('view-missing')).toHaveCount(0);
  await checkpoint(page, info, '01-builtin-short-link');

  // it stays so over the next refreshes (the list is not re-read with other conditions)
  await page.waitForTimeout(6000);
  await expect(row(page, hold.id)).toBeVisible();
  await expect(row(page, draft.id)).toHaveCount(0);

  await page.goBack();
  await expect(page, 'the short link replaced its own entry').toHaveURL(`${engineUrl()}/inbox`);

  // 格式不對的 id，帶著非預設條件
  await page.goto(`${engineUrl()}/tasks?view=abc&state=DONE`);
  await expect(page.getByTestId('view-missing')).toBeVisible();
  await expect(page).toHaveURL(`${engineUrl()}/tasks`);
  await expect(page.getByTestId('tasks-total')).toBeVisible();
  await expect(page.locator('[data-testid="filter-chip"][data-field="state"]'), 'no DONE filter left on the list').toHaveCount(0);
  await expect(row(page, draft.id), 'the default list').toBeVisible();
  await expect(page.locator('[data-testid="view-item"][data-active="true"]')).toHaveCount(0);
  await expect(page.getByTestId('error-banner')).toHaveCount(0);
  await checkpoint(page, info, '02-bad-id-with-conditions');
});
