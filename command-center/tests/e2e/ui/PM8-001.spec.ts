// PM8-001 指令選單：用任務標題的一部分找到任務並前往；在搜尋框打「j」「?」不觸發快捷鍵 (PM-8 R1, R10; ADR-0028 §9; extension case,
// not in the frozen catalog: dev regression).
// Given operator 有權限的專案裡有一個標題獨特的任務
// When operator 在任何頁面（這裡是總覽）按 Ctrl+K，輸入標題的一部分（其中打了「j」與「?」），停一下後移到該任務按 Enter
// Then 選單開啟時焦點在輸入框；「j」「?」只是文字（沒有開快捷鍵說明）；結果出現該任務（狀態 pill 與專案名稱）；Enter 後到任務頁、選單關閉
import { test, expect, checkpoint } from '../support/fixtures';
import { draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';

test('PM8-001 | 指令選單：找到任務並前往', {
  annotation: [{ type: 'case_id', description: 'PM8-001' }, { type: 'requirement_id', description: 'PM8-R1' },
    { type: 'requirement_id', description: 'PM8-R10' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const label = `PM8-001-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const task = await draftTask(op, seeded.projectId, `${label} 調整 j?q 報表`);

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/`);
  await page.keyboard.press('Control+k');
  const palette = page.getByTestId('palette');
  await expect(palette).toBeVisible();
  const input = page.getByTestId('palette-input');
  await expect(input).toBeFocused();

  // R10: the letters go into the box; no shortcut sheet opens
  await input.pressSequentially(`${label} 調整 j?q`);
  await expect(input).toHaveValue(`${label} 調整 j?q`);
  await expect(page.getByTestId('shortcut-help')).toBeHidden();

  const hit = page.locator(`[data-testid="palette-item"][data-kind="task"][data-id="task:${task.id}"]`);
  await expect(hit).toBeVisible();
  await expect(hit.locator('.pill')).toHaveText('草稿');
  await expect(hit).toHaveAttribute('data-state', 'DRAFT');
  await expect(hit).toContainText(label);
  await checkpoint(page, info, '01-task-found');

  const items = page.getByTestId('palette-item');
  const index = await items.evaluateAll((els, id) => els.findIndex((e) => e.getAttribute('data-id') === id), `task:${task.id}`);
  expect(index, 'the task is in the list').toBeGreaterThanOrEqual(0);
  for (let i = 0; i < index; i++) await page.keyboard.press('ArrowDown');
  await expect(hit).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/tasks/${task.id}$`));
  await expect(palette).toBeHidden();
  await expect(page.getByTestId('task-head')).toContainText(label);
});
