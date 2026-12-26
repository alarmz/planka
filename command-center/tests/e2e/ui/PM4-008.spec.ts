// PM4-008 只用鍵盤儲存檢視 (PM-4 R12; README UX 規則 5; extension case, not in the frozen catalog: dev regression).
// Given operator 在任務頁，網址已有篩選（專案＝這個專案、狀態＝草稿）
// When 只用鍵盤：Tab 到「儲存檢視」按 Enter；先按 Esc 取消；再開一次，輸入名稱後按 Enter；
//      然後 Tab 到左側剛存的 view 按 Enter
// Then 對話框打開時焦點在名稱欄；名稱空白時不能儲存；Esc 關閉對話框、不儲存、焦點回到「儲存檢視」；
//      輸入名稱按 Enter 後 view 存好並成為目前的 view；左側的 view 可以用 Tab 到達、Enter 套用，焦點有可見外框
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, seedBoard, webLogin, draftTask } from '../support/s1';
import type { Page } from '@playwright/test';

type View = { id: string; name: string; query: string };
type Focus = { testid: string | null; viewId: string | null };
const focused = (page: Page): Promise<Focus> => page.evaluate(() => {
  const e = document.activeElement;
  return { testid: e?.getAttribute('data-testid') ?? null, viewId: e?.closest('[data-testid="view-item"]')?.getAttribute('data-view-id') ?? null };
});
/** Tab forward until `hit`. Bounded, so a missing element fails instead of looping — by one full round of the page's own
 *  controls, not by a fixed number: the operator account is shared by every run and each saved view in the sidebar is two
 *  tab stops (its link and its 「⋯」), so a fixed 120 is too few once the account holds many views (FIX-X2 整合者補充 2).
 *  A failure lists where the focus went, so a real trap can be told from a long way. */
async function tabTo(page: Page, hit: (f: Focus) => boolean, what: string): Promise<Focus> {
  const controls = await page.evaluate(() => document.querySelectorAll('a[href], button, input, select, textarea, [tabindex]').length);
  const max = controls + 20;
  const seen: string[] = [];
  for (let i = 0; i < max; i++) {
    await page.keyboard.press('Tab');
    const f = await focused(page);
    if (hit(f)) return f;
    seen.push(f.testid ?? '-');
  }
  throw new Error(`Tab did not reach ${what} within ${max} presses (the page has ${controls} controls). Focus went through: ${seen.join(' ')}`);
}

test('PM4-008 | 只用鍵盤：開儲存對話框、輸入名稱、儲存', {
  annotation: [{ type: 'case_id', description: 'PM4-008' }, { type: 'requirement_id', description: 'PM4-R12' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const label = `PM4-008-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  await draftTask(op, seeded.projectId, `${label} 任務`);
  const mine = async () => (await op.ok<{ items: View[] }>('/views')).items.filter((v) => v.name === label);
  try {
    await webLogin(page, 'operator');
    await page.goto(`${engineUrl()}/tasks?project_id=${seeded.projectId}&state=DRAFT`);
    await expect(page.getByTestId('task-row')).toHaveCount(1);
    await expect(page.getByTestId('view-save')).toBeVisible();
    await expect(page.getByTestId('view-save'), 'the button can take the focus').toBeEnabled();
    await expect(page.getByTestId('views-loading'), 'the sidebar has its list: the tab stops no longer change').toHaveCount(0);

    // 開對話框 → Esc
    await tabTo(page, (f) => f.testid === 'view-save', '儲存檢視');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('view-save-dialog')).toBeVisible();
    expect((await focused(page)).testid, 'the dialog opens with the name focused').toBe('view-save-name');
    await expect(page.getByTestId('view-save-submit'), 'no name yet').toBeDisabled();
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('view-save-dialog'), 'Enter with an empty name stores nothing').toBeVisible();
    await page.keyboard.type('不會存的名稱');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('view-save-dialog')).toHaveCount(0);
    await expect(page.getByTestId('view-save'), 'Esc returns focus to the button that opened the dialog').toBeFocused();
    expect(await mine(), 'Esc stored nothing').toHaveLength(0);

    // 再開一次：輸入名稱、Enter
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('view-save-dialog')).toBeVisible();
    await expect(page.getByTestId('view-save-name'), 'a cancelled name is not kept').toHaveValue('');
    await page.keyboard.type(label);
    await checkpoint(page, info, '01-dialog-keyboard');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('view-save-dialog')).toHaveCount(0);
    const stored = await mine();
    expect(stored, 'exactly one view was stored').toHaveLength(1);
    const id = stored[0].id;
    const q = new URLSearchParams(stored[0].query);
    expect(q.getAll('project_id')).toEqual([seeded.projectId]);
    expect(q.getAll('state')).toEqual(['DRAFT']);
    const saved = page.locator(`[data-testid="view-item"][data-view-id="${id}"]`);
    await expect(saved).toHaveAttribute('data-active', 'true');
    await expect(page.getByTestId('view-modified')).toHaveCount(0);
    // 「儲存檢視」 is gone now (nothing is modified): the keyboard goes on from the new view, not from <body> (PM-RX2 R12 row)
    await expect(saved.getByTestId('view-link'), 'focus after saving').toBeFocused();

    // 左側的 view 可以用鍵盤到達與套用
    await page.goto(`${engineUrl()}/tasks`);
    await expect(saved).toBeVisible();
    await tabTo(page, (f) => f.testid === 'view-link' && f.viewId === id, 'the saved view in the sidebar');
    const outline = await saved.getByTestId('view-link').evaluate((el) => getComputedStyle(el).outlineStyle);
    expect(outline, 'the focused view has a visible outline').not.toBe('none');
    await checkpoint(page, info, '02-sidebar-focus');
    await page.keyboard.press('Enter');
    await expect(saved).toHaveAttribute('data-active', 'true');
    await expect(page).toHaveURL(/[?&]state=DRAFT(&|$)/);
    await expect(page.getByTestId('task-row')).toHaveCount(1);
  } finally {
    for (const v of await mine()) await op.call('DELETE', `/views/${v.id}`);
  }
});
