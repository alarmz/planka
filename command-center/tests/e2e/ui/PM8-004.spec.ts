// PM8-004 指令選單的鍵盤與空白狀態 (PM-8 R4, R5, R6; ADR-0028 §9 原生 <dialog>; extension case, not in the frozen catalog: dev regression).
// Given operator 在任務頁，焦點在上方選單的「任務」連結
// When 按 Ctrl+K；不輸入、按 Tab 數次；按 Esc；再開一次，按 ↓ 再 Enter；再開一次，輸入找不到的字
// Then 沒輸入時列出頁面；開著時背景不能捲動、Tab 一直留在選單裡；Esc 關閉後焦點回到原本的連結；↓＋Enter 到第二個頁面「收件匣」；
//      沒有結果時顯示「找不到符合的項目」
import { test, expect, checkpoint } from '../support/fixtures';
import { engineUrl, webLogin } from '../support/s1';

test('PM8-004 | 指令選單：頁面清單、焦點、沒有結果', {
  annotation: [{ type: 'case_id', description: 'PM8-004' }, { type: 'requirement_id', description: 'PM8-R4' },
    { type: 'requirement_id', description: 'PM8-R5' }, { type: 'requirement_id', description: 'PM8-R6' }],
}, async ({ page }, info) => {
  test.setTimeout(120_000);
  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/tasks`);
  const trigger = page.getByTestId('nav-tasks');
  await trigger.focus();
  const palette = page.getByTestId('palette');
  const overflow = () => page.evaluate(() => getComputedStyle(document.documentElement).overflow);

  // R4: nothing typed lists the pages
  await page.keyboard.press('Control+k');
  await expect(palette).toBeVisible();
  const pages = palette.locator('[data-testid="palette-item"][data-kind="page"]');
  await expect(pages.locator('.palette-label')).toHaveText(['總覽', '收件匣', '任務', '專案', 'Agent 群組', 'Insights', '測試中心']);
  expect(await overflow(), 'the page behind does not scroll').toBe('hidden');
  await checkpoint(page, info, '01-pages');

  // R5: Tab never reaches the page behind
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => !!document.activeElement?.closest('[data-testid="palette"]')), `Tab ${i + 1} stays in the menu`).toBe(true);
  }
  // R5: Esc closes and gives the focus back
  await page.keyboard.press('Escape');
  await expect(palette).toBeHidden();
  await expect(trigger).toBeFocused();
  expect(await overflow()).not.toBe('hidden');

  // R4: ↓ and Enter go to a page
  await page.keyboard.press('Control+k');
  await expect(page.getByTestId('palette-input')).toBeFocused();
  await expect(pages.nth(0)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowDown');
  await expect(pages.nth(1)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`${engineUrl()}/inbox$`));
  await expect(palette).toBeHidden();

  // R6: nothing found
  await page.keyboard.press('Control+k');
  await page.getByTestId('palette-input').fill(`zz-沒有這個-${Date.now()}`);
  await expect(page.getByTestId('palette-empty')).toHaveText('找不到符合的項目');
  await expect(page.getByTestId('palette-item')).toHaveCount(0);
  await checkpoint(page, info, '02-nothing-found');
});
