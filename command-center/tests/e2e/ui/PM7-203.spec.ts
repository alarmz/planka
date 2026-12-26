// Given 一個已核准任務與空的里程碑
// When operator 在任務資訊選取里程碑
// Then 里程碑進度由 0/0 變成 0/1，viewer 只能看到名稱
import { test, expect } from '../support/fixtures';
import { approvedTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { grant } from '../support/s3';

test('PM7-203 | 任務里程碑與進度', {
  annotation: [{ type: 'case_id', description: 'PM7-203' }, { type: 'requirement_id', description: 'PM7-R10' }],
}, async ({ page, request, browser }) => {
  const { projectId } = await seedBoard(request, `PM7-203-${Date.now()}`);
  const op = await engineLogin(request, 'operator');
  const task = await approvedTask(op, projectId, '加入 Beta');
  const path = `/projects/${projectId}/milestones`;
  expect((await op.post(path, { name: 'Beta' })).status).toBe(201);
  await webLogin(page, 'operator');
  const progress = page.getByTestId('milestone-progress');
  await page.goto(engineUrl() + path);
  await expect(progress).toContainText('完成 0／共 0');
  const url = `${engineUrl()}/tasks/${task.id}`;
  await page.goto(url);
  const saved = page.waitForResponse(r => r.url().endsWith(`/tasks/${task.id}/milestone`) && r.request().method() === 'PUT');
  await page.getByTestId('task-milestone-select').selectOption({ label: 'Beta' });
  expect((await saved).ok()).toBeTruthy();
  await page.goto(engineUrl() + path);
  await expect(progress).toContainText('完成 0／共 1');
  grant('viewer', projectId);
  const viewer = await browser.newPage();
  await webLogin(viewer, 'viewer');
  await viewer.goto(url);
  await expect(viewer.getByTestId('task-milestone')).toHaveText('Beta');
  await expect(viewer.getByTestId('task-milestone-select')).toHaveCount(0);
  // FIX-X3 minor 2：兩個分頁都已讀取 Beta，另一人新增並重新指派。
  await page.goto(url);
  const selected = page.getByTestId('task-milestone-select').locator('option:checked');
  await expect(selected).toHaveText('Beta');
  const gamma = await op.post(path, { name: 'Gamma' });
  expect(gamma.status).toBe(201);
  expect((await op.call('PUT', `/tasks/${task.id}/milestone`, { data: { milestone_id: gamma.body.id } })).status).toBe(200);
  await expect(selected).toHaveText('Gamma', { timeout: 10000 });
  await expect(viewer.getByTestId('task-milestone')).toHaveText('Gamma', { timeout: 10000 });
  await viewer.close();
});
