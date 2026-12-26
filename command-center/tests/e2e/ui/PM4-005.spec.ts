// PM4-005 刪除 view 要再確認一次 (PM-4 R7; extension case, not in the frozen catalog: dev regression).
// Given operator 有一個自己的 view，而且正在這個 view 上
// When 在它的「⋯」選單按「刪除」後按「取消」；再按一次「刪除」後按 Esc；再按一次「刪除」後按「刪除檢視」
// Then 確認框寫出 view 的名稱；取消與 Esc 都不刪除（清單與伺服器都還在）、焦點回到「⋯」；
//      確認後它從清單消失、伺服器上也沒有了，畫面留在原本的條件但不再屬於任何 view，也不出現「已不存在」
import { test, expect, checkpoint } from '../support/fixtures';
import { brief, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import type { Page } from '@playwright/test';

type View = { id: string; name: string };
const item = (page: Page, id: string) => page.locator(`[data-testid="view-item"][data-view-id="${id}"]`);

test('PM4-005 | 刪除 view：確認框寫出名稱；取消不變，確認後從清單消失', {
  annotation: [{ type: 'case_id', description: 'PM4-005' }, { type: 'requirement_id', description: 'PM4-R7' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const label = `PM4-005-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const made = await op.post<View>('/views', { name: label, query: `project_id=${seeded.projectId}&state=DRAFT` });
  expect(made.status, `create view: HTTP ${made.status} ${brief(made.body)}`).toBe(201);
  const id = made.body.id;
  const exists = async () => (await op.ok<{ items: View[] }>('/views')).items.some((v) => v.id === id);
  try {
    await webLogin(page, 'operator');
    await page.goto(`${engineUrl()}/tasks?view=${id}`);
    await expect(item(page, id)).toHaveAttribute('data-active', 'true');
    await expect(page).toHaveURL(/[?&]state=DRAFT(&|$)/);
    const openDelete = async () => {
      await item(page, id).getByTestId('view-menu').click();
      await page.getByTestId('view-delete').click();
      await expect(page.getByTestId('view-delete-dialog')).toBeVisible();
    };

    // 取消
    await openDelete();
    await expect(page.getByTestId('view-delete-text'), 'the confirmation names the view').toContainText(label);
    await checkpoint(page, info, '01-confirm');
    await page.getByTestId('view-delete-cancel').click();
    await expect(page.getByTestId('view-delete-dialog')).toHaveCount(0);
    await expect(item(page, id), 'cancel: still listed').toHaveCount(1);
    expect(await exists(), 'cancel: still on the server').toBe(true);
    await expect(item(page, id).getByTestId('view-menu'), 'focus returns to the ⋯ that opened it').toBeFocused();

    // Esc
    await openDelete();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('view-delete-dialog')).toHaveCount(0);
    await expect(item(page, id)).toHaveCount(1);
    expect(await exists(), 'Esc: still on the server').toBe(true);

    // 確認
    await openDelete();
    await page.getByTestId('view-delete-confirm').click();
    await expect(page.getByTestId('view-delete-dialog')).toHaveCount(0);
    await expect(item(page, id), 'confirmed: gone from the list').toHaveCount(0);
    expect(await exists(), 'confirmed: gone from the server').toBe(false);
    const p = new URL(page.url()).searchParams;
    expect(p.has('view'), 'the address no longer names the deleted view').toBe(false);
    expect(p.getAll('state'), 'the screen itself stays').toEqual(['DRAFT']);
    await expect(page.getByTestId('view-missing'), 'deleting it yourself is not 「已不存在」').toHaveCount(0);
    await expect(page.getByTestId('error-banner')).toHaveCount(0);
    await checkpoint(page, info, '02-deleted');
    await page.reload();
    await expect(page.getByTestId('view-sidebar')).toBeVisible();
    await expect(item(page, id)).toHaveCount(0);
  } finally {
    await op.call('DELETE', `/views/${id}`);
  }
});
