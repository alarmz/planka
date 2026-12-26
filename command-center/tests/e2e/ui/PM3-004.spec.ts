// PM3-004 任務頁的預覽跟著焦點走；查詢條件改變後任務不在結果裡就關閉 (FIX-X1: PM-RX1 #2、PM-RX4 #1 #2; PM-8 R7、R13 在 X1
// 掛載處的部分; extension case, not in the frozen catalog: dev regression).
// Given 一個專案有三個草稿任務
// When operator 在清單上聚焦第一列按 Space，用 ↓、K、J 移動；按 Esc；再開預覽後點另一列的「預覽」按鈕兩次；
//      開著預覽改排序，再用篩選選「狀態：完成」；到看板聚焦第一張卡片按 Space，按 Tab、Shift+Tab，再按 Esc
// Then 面板永遠是目前有焦點的那個任務（↓、K、J、Tab 之後都換成新的那一個）；Esc 關閉後焦點留在目前那一列／那張卡片；
//      另一列的「預覽」按鈕是換成那個任務，同一個再按才是關閉；改排序（任務還在結果裡）預覽不動；
//      篩成沒有這個任務的結果後預覽自動關閉
import { test, expect, checkpoint } from '../support/fixtures';
import { draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';

test('PM3-004 | 預覽跟著焦點；條件改變後關閉', {
  annotation: [{ type: 'case_id', description: 'PM3-004' }, { type: 'requirement_id', description: 'PM8-R7' },
    { type: 'requirement_id', description: 'PM8-R13' }],
}, async ({ page, request }, info) => {
  test.setTimeout(240_000);
  const label = `PM3-004-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  for (const n of ['甲', '乙', '丙']) await draftTask(op, seeded.projectId, `${label} ${n}`);

  await webLogin(page, 'operator');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${engineUrl()}/tasks?project_id=${seeded.projectId}&group=none`);
  const rows = page.locator('tr[data-task-id]');
  await expect(rows).toHaveCount(3);
  const ids = await rows.evaluateAll((els) => els.map((e) => e.getAttribute('data-task-id')!));
  const row = (i: number) => page.locator(`tr[data-task-id="${ids[i]}"]`);
  const panel = page.getByTestId('peek-panel');
  const shows = (i: number, why: string) => expect(panel, why).toHaveAttribute('data-peek-task', ids[i]);

  // the list: the panel follows J / K / ↑ / ↓
  await row(0).focus();
  await expect(panel, 'moving the focus never opens the preview').toHaveCount(0);
  await page.keyboard.press(' ');
  await shows(0, 'Space opens the focused row');
  await page.keyboard.press('ArrowDown');
  await expect(row(1)).toBeFocused();
  await shows(1, '↓: the panel follows');
  await page.keyboard.press('k');
  await expect(row(0)).toBeFocused();
  await shows(0, 'K: the panel follows');
  await page.keyboard.press('j');
  await page.keyboard.press('j');
  await expect(row(2)).toBeFocused();
  await shows(2, 'J twice');
  await expect(panel.getByTestId('peek-title'), 'the content is that task\'s, not the one the panel was opened on')
    .toHaveText((await op.task(ids[2])).title as string);
  await checkpoint(page, info, '01-list-peek-follows');
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(row(2), 'Esc: the focus stays on the current row').toBeFocused();

  // the 「預覽」 button of another row switches; of the same row closes
  await page.keyboard.press(' ');
  await shows(2, 'open again');
  await row(0).hover();
  await row(0).getByTestId('task-peek').click();
  await shows(0, 'another row\'s button shows that task (it does not close the panel)');
  await row(0).getByTestId('task-peek').click();
  await expect(panel, 'the same task again closes it').toBeHidden();

  // other conditions that still hold the task: the preview stays
  await row(1).focus();
  await page.keyboard.press(' ');
  await shows(1, 'open on the second row');
  await page.getByTestId('tasks-sort').selectOption('priority');
  await expect(page).toHaveURL(/[?&]sort=priority(&|$)/);
  await expect(rows).toHaveCount(3);
  await page.waitForResponse((r) => r.url().includes('/api/v1/tasks?') && r.url().includes('sort=priority') && r.status() === 200);
  await shows(1, 'the task is still in the result: the preview stays');

  // conditions without the task: the preview closes by itself
  await page.getByTestId('filter-menu').click();
  await page.locator('[data-testid=filter-field][data-field=state]').click();
  await page.locator('[data-testid=filter-option][data-value="DONE"]').check();
  await expect(page).toHaveURL(/[?&]state=DONE(&|$)/);
  await expect(page.getByTestId('tasks-empty')).toBeVisible();
  await expect(panel, 'the previewed task is not in the new result').toBeHidden();
  await checkpoint(page, info, '02-closed-after-filter');

  // the board: Tab between cards
  await page.goto(`${engineUrl()}/tasks?layout=board&project_id=${seeded.projectId}`);
  const cards = page.locator('[data-testid=board-column][data-stage=planning] [data-testid=board-card]');
  await expect(cards).toHaveCount(3);
  const cardIds = await cards.evaluateAll((els) => els.map((e) => e.getAttribute('data-task-id')!));
  await cards.nth(0).focus();
  await page.keyboard.press(' ');
  await expect(panel).toHaveAttribute('data-peek-task', cardIds[0]);
  await page.keyboard.press('Tab');
  await expect(cards.nth(1)).toBeFocused();
  await expect(panel, 'Tab to the next card: the panel follows').toHaveAttribute('data-peek-task', cardIds[1]);
  await page.keyboard.press('Shift+Tab');
  await expect(cards.nth(0)).toBeFocused();
  await expect(panel).toHaveAttribute('data-peek-task', cardIds[0]);
  await page.keyboard.press('Tab');
  await expect(panel).toHaveAttribute('data-peek-task', cardIds[1]);
  await checkpoint(page, info, '03-board-peek-follows');
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(cards.nth(1), 'Esc: the focus stays on the current card').toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page, 'Enter opens the card that has the focus').toHaveURL(new RegExp(`/tasks/${cardIds[1]}$`));
});
