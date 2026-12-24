// PM8-009 上方選單的「搜尋 Ctrl K」按鈕；窄視窗時預覽面板蓋在清單上方、整頁不橫向捲動 (PM-8 A「給不知道快捷鍵的人」、B「小於 1280px
// 時面板蓋在清單上方」; README UX 規則 6; extension case, not in the frozen catalog: dev regression).
// Needs the integrator's mount of <PaletteButton /> in App.tsx and X1's mount of <PeekPanel> (§4.1).
// Given operator 有權限的專案裡有一個任務
// When operator 點上方的「搜尋」按鈕；Esc；把視窗設成 1024px，在任務清單聚焦那一列按 Space
// Then 指令選單開啟，Esc 後焦點回到按鈕；1024px 時面板蓋在清單上方（清單寬度不變），整頁沒有橫向捲動
import { test, expect, checkpoint } from '../support/fixtures';
import { draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';

test('PM8-009 | 搜尋按鈕與窄視窗的預覽', {
  annotation: [{ type: 'case_id', description: 'PM8-009' }, { type: 'requirement_id', description: 'PM8-R1' },
    { type: 'requirement_id', description: 'PM8-R7' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const label = `PM8-009-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const task = await draftTask(op, seeded.projectId, `${label} 窄視窗`);

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/`);
  const button = page.getByTestId('palette-button');
  await expect(button).toContainText('搜尋');
  await expect(button).toContainText('K');
  await button.click();
  await expect(page.getByTestId('palette')).toBeVisible();
  await expect(page.getByTestId('palette-input')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(button).toBeFocused();

  await page.setViewportSize({ width: 1024, height: 800 });
  await page.goto(`${engineUrl()}/tasks?project_id=${seeded.projectId}`);
  const row = page.locator(`tr[data-task-id="${task.id}"]`);
  await expect(row).toBeVisible();
  const before = (await page.getByTestId('tasks-list').boundingBox())!.width;
  await row.focus();
  await page.keyboard.press(' ');
  const panel = page.getByTestId('peek-panel');
  await expect(panel).toHaveAttribute('data-peek-task', task.id);
  expect(await panel.evaluate((e) => getComputedStyle(e).position), 'the panel floats over the list').toBe('fixed');
  expect((await page.getByTestId('tasks-list').boundingBox())!.width, 'the list is not squeezed').toBe(before);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no page-wide horizontal scroll').toBe(true);
  await checkpoint(page, info, '01-narrow-peek');
});
