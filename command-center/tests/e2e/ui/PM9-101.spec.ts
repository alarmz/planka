// Given 同一任務有使用不同指引版本及無指引的執行紀錄
// When 使用者查看任務
// Then 每列依領取時的版本顯示，空值與舊格式不顯示
import { test, expect } from '../support/fixtures';
import { draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';

test('PM9-101 | 各次執行的指引版本', {
  annotation: [{ type: 'case_id', description: 'PM9-101' }, { type: 'requirement_id', description: 'PM9-R13' }],
}, async ({ page, request }) => {
  const { projectId } = await seedBoard(request, `PM9-101-${Date.now()}`);
  const task = await draftTask(await engineLogin(request, 'operator'), projectId, '指引版本');
  await webLogin(page, 'operator');
  await page.route(`**/api/v1/tasks/${task.id}/attempts`, route => route.fulfill({ json: {
    items: [2, null, 7, undefined].map((guidance_revision, i) => ({
      guidance_revision, id: String(i), seq: i + 1, state: 'succeeded', stage_kind: 'dev',
    })),
  } }));
  await page.goto(`${engineUrl()}/tasks/${task.id}`);
  const rows = page.getByTestId('attempt-row');
  await expect(rows).toHaveCount(4);
  await expect(rows.nth(0)).toContainText('指引 第 2 版');
  await expect(rows.nth(2)).toContainText('指引 第 7 版');
  for (const i of [1, 3]) await expect(rows.nth(i)).not.toContainText('指引');
});
