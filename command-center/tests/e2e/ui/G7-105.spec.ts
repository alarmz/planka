// G7-105 /proposals?new=1：可以提案的人直接看到表單；不能的人看到清單與一句說明 (FIX-W3 minor「整合入口」; W3-2; extension case, not
// in the frozen catalog: dev regression).
// Given owner 是某個專案的 owner（可以提出新專案）；outsider 沒有任何專案也沒有全域角色
// When 兩個人分別開 /proposals?new=1（專案頁「提出新專案」連結的網址）
// Then owner 直接看到表單、焦點在構想欄，網址的 new=1 被清掉（重新整理不會再自動開）；取消後回到清單與按鈕；
//      outsider 看到清單與「你目前不能提出新專案」的說明，沒有表單也沒有按鈕
import { test, expect, checkpoint } from '../support/fixtures';
import { engineUrl, seedBoard, webLogin } from '../support/s1';
import { grant } from '../support/s3';
import { dropOutsiderGrants } from '../support/s3';

test.afterEach(() => dropOutsiderGrants());   // the outsider identity owns nothing on this stack once the test is over

test('G7-105 | 從專案頁的「提出新專案」進來：直接開表單，或說明為什麼不能', {
  annotation: [{ type: 'case_id', description: 'G7-105' }, { type: 'requirement_id', description: 'W3-2 FIX-W3-entry' }],
}, async ({ page, request }, info) => {
  const seeded = await seedBoard(request, `G7-105-${Date.now()}`);
  grant('owner', seeded.projectId);

  await webLogin(page, 'owner');
  await page.goto(`${engineUrl()}/proposals?new=1`);
  await expect(page.getByTestId('proposal-form')).toBeVisible();
  await expect(page.getByTestId('proposal-idea')).toBeFocused();
  await expect(page, 'the parameter is used once').toHaveURL(/\/proposals$/);
  await checkpoint(page, info, '01-form-opened');
  await page.reload();
  await expect(page.getByTestId('proposals-page')).toHaveAttribute('data-me', 'ready');
  await expect(page.getByTestId('proposal-new')).toBeVisible();
  await expect(page.getByTestId('proposal-form'), 'a reload does not open it again').toHaveCount(0);

  await page.context().clearCookies();
  await webLogin(page, 'outsider');
  await page.goto(`${engineUrl()}/proposals?new=1`);
  await expect(page.getByTestId('proposals-page')).toHaveAttribute('data-me', 'ready');
  await expect(page.getByTestId('proposals-cannot-propose')).toContainText('你目前不能提出新專案');
  await expect(page.getByTestId('proposals-empty').or(page.getByTestId('proposals-table'))).toBeVisible();
  await expect(page.getByTestId('proposal-form')).toHaveCount(0);
  await expect(page.getByTestId('proposal-new')).toHaveCount(0);
  await checkpoint(page, info, '02-cannot-propose');
});
