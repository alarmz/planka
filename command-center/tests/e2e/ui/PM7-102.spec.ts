// PM7-102 任務頁：專案權限被撤銷後，篩選 chip 不再顯示那個專案的里程碑名稱 (FIX-X1: PM-RX1 #4; PM-7 R12 的畫面部分、README「權限」;
// extension case, not in the frozen catalog: dev regression).
// Given operator 有權限的專案裡有一個里程碑與一個屬於它的任務，operator 開著用該里程碑篩選的任務頁（清單顯示「里程碑」欄）
// When 管理員撤銷 operator 在這個專案的權限；operator 不重新整理，只打開「＋篩選」（選項會重新讀取）
// Then 撤銷前 chip 與「里程碑」欄都顯示里程碑名稱；撤銷後 chip 只剩網址裡的 id 開頭 8 碼、篩選選項裡沒有這個里程碑、
//      清單沒有任務，整個頁面上找不到里程碑名稱
import { test, expect, checkpoint } from '../support/fixtures';
import { brief, draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { revoke } from '../support/s3';

test('PM7-102 | 任務清單：撤權後不顯示里程碑名稱', {
  annotation: [{ type: 'case_id', description: 'PM7-102' }, { type: 'requirement_id', description: 'PM7-R12' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const label = `PM7-102-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const name = `機密里程碑 ${label}`;
  const created = await op.post<{ id: string }>(`/projects/${seeded.projectId}/milestones`, { name });
  expect(created.status, `create milestone: HTTP ${created.status} ${brief(created.body)}`).toBe(201);
  const milestoneId = created.body.id;
  const task = await draftTask(op, seeded.projectId, `${label} 任務`);
  const assigned = await op.call('PUT', `/tasks/${task.id}/milestone`, { data: { milestone_id: milestoneId }, idempotent: true });
  expect(assigned.status, `assign milestone: HTTP ${assigned.status} ${brief(assigned.body)}`).toBe(200);

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/tasks?milestone_id=${milestoneId}&project_id=${seeded.projectId}`);
  const chip = page.locator('[data-testid=filter-chip][data-field=milestone_id]');
  const option = page.locator(`[data-testid=filter-option][data-value="${milestoneId}"]`);
  await expect(page.getByTestId('task-row')).toHaveCount(1);
  await expect(chip, 'with the grant: the name').toContainText(`里程碑：${name}`);
  await page.getByTestId('tasks-columns').click();
  await page.locator('[data-testid=column-option][data-value="milestone"]').check();
  await page.keyboard.press('Escape');
  await expect(page.locator(`[data-testid=task-row][data-task-id="${task.id}"] [data-col=milestone]`)).toHaveText(name);
  await checkpoint(page, info, '01-with-grant');

  try {
    revoke('operator', seeded.projectId);
    // no reload: the page stays mounted. Opening the filter menu reads the choices again.
    await page.getByTestId('filter-menu').click();
    await page.locator('[data-testid=filter-field][data-field="milestone_id"]').click();
    await expect(option, 'the milestone is no longer a choice').toHaveCount(0);
    await expect(chip, 'only what the address already holds: the start of the id').toHaveText(new RegExp(`里程碑：${milestoneId.slice(0, 8)}`));
    await expect(chip).not.toContainText(name);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('tasks-empty'), 'the list follows at its next refresh').toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(name, { exact: false }), 'the name is nowhere on the page').toHaveCount(0);
    await checkpoint(page, info, '02-revoked');
  } finally {
    await page.getByTestId('tasks-columns').click().catch(() => undefined); // leave the personal column choice as it was found
    await page.locator('[data-testid=column-option][data-value="milestone"]').uncheck().catch(() => undefined);
  }
});
