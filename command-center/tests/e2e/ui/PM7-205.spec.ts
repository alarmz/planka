// Given 總覽沒有專案
// When 套用再清除 P0 篩選
// Then 空白提示符合當前條件
import { test, expect } from '../support/fixtures';
import { engineUrl, webLogin } from '../support/s1';

test('PM7-205 | FIX-X3 minor 4 總覽空白提示', {
  annotation: [{ type: 'case_id', description: 'PM7-205' }, { type: 'requirement_id', description: 'PM7-R8' }],
}, async ({ page }) => {
  await webLogin(page, 'operator');
  await page.route(/\/api\/v1\/dashboard(\?|$)/, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), projects: [] } });
  });
  await page.goto(engineUrl() + '/');
  const empty = page.locator('table').first().locator('tbody td');
  await expect(empty).toHaveText('你目前沒有任何專案的權限。');
  await page.getByTestId('filter-priority').selectOption('0');
  await expect(empty).toHaveText('沒有符合的專案。請調整篩選條件。');
  await page.getByTestId('filter-priority').selectOption('');
  await expect(empty).toHaveText('你目前沒有任何專案的權限。');
});
