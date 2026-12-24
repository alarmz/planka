// PM8-008 看板上聚焦卡片按 Space 開預覽、按 Enter 進任務頁 (PM-8 R13; ADR-0028 §9; extension case, not in the frozen catalog:
// dev regression). Needs X1's board (PM-3) with focusable cards that carry `data-task-id`, and its mount of <PeekPanel> (§4.1).
// Given operator 有權限的專案裡有一個草稿任務
// When operator 在看板檢視聚焦那張卡片按 Space，按 Esc，再按 Enter
// Then Space 後右側面板是該任務；Esc 關閉、焦點回到卡片；Enter 到任務頁
import { test, expect, checkpoint } from '../support/fixtures';
import { draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';

test('PM8-008 | 看板的 Space 預覽', {
  annotation: [{ type: 'case_id', description: 'PM8-008' }, { type: 'requirement_id', description: 'PM8-R13' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const label = `PM8-008-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const task = await draftTask(op, seeded.projectId, `${label} 看板上的卡片`);

  await webLogin(page, 'operator');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${engineUrl()}/tasks?layout=board&project_id=${seeded.projectId}`);
  const card = page.locator(`[data-task-id="${task.id}"]`).first();
  await expect(card).toBeVisible();
  await card.focus();
  await page.keyboard.press(' ');
  const panel = page.getByTestId('peek-panel');
  await expect(panel).toHaveAttribute('data-peek-task', task.id);
  await expect(panel.getByTestId('peek-title')).toHaveText(`${label} 看板上的卡片`);
  await checkpoint(page, info, '01-board-peek');

  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(card).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/tasks/${task.id}$`));
});
