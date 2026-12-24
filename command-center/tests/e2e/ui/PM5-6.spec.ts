// PM5-6 收件匣：沒有項目時顯示空白狀態 (PM5-R14; ADR-0028 §6; extension case, not in the frozen catalog: dev regression).
// Given 一個沒有任何專案權限的使用者（收件匣沒有項目）
// When 他打開收件匣；再選一個類型
// Then 顯示「沒有等你處理的事。」，沒有任何列，選單「收件匣」旁沒有數字，不是錯誤畫面；選了類型仍是空白狀態並可以回到「全部」
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, webLogin } from '../support/s1';

type Inbox = { items: unknown[]; unread_count: number };

test('PM5-6 | 收件匣：空白狀態', {
  annotation: [{ type: 'case_id', description: 'PM5-6' }, { type: 'requirement_id', description: 'PM5-R14' }],
}, async ({ page, request }, info) => {
  const outsider = await engineLogin(request, 'outsider');
  expect(await outsider.ok<Inbox>('/me/inbox'), 'precondition: nothing waits for the outsider').toEqual({ items: [], unread_count: 0 });

  await webLogin(page, 'outsider');
  await page.goto(`${engineUrl()}/inbox`);
  await expect(page.getByTestId('inbox-page')).toBeVisible();
  await expect(page.getByTestId('inbox-empty')).toHaveText('沒有等你處理的事。');
  await expect(page.getByTestId('inbox-row')).toHaveCount(0);
  await expect(page.getByTestId('inbox-unread'), 'no number when nothing is unread').toHaveCount(0);
  await expect(page.getByTestId('error-banner')).toHaveCount(0);
  await expect(page.getByTestId('inbox-error')).toHaveCount(0);
  await expect(page.getByTestId('inbox-mark-all')).toBeDisabled();
  await checkpoint(page, info, '01-empty');

  await page.getByTestId('inbox-filter-question').click();
  await expect(page.getByTestId('inbox-empty')).toContainText('沒有等你處理的事。');
  await page.getByTestId('inbox-show-all').click();
  await expect(page).toHaveURL(/\/inbox$/);
  await expect(page.getByTestId('inbox-empty')).toHaveText('沒有等你處理的事。');
});
