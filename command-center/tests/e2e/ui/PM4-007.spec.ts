// PM4-007 打開已刪除 view 的連結 (PM-4 R9; extension case, not in the frozen catalog: dev regression).
// Given 一個 view 的連結 /tasks?view=<id>，而這個 view 已經被刪除；專案有一個草稿任務
// When operator 打開這個連結；另外也打開「帶著條件」的連結（view=<id>&state=DONE）與格式不對的 view=abc
// Then 顯示「這個檢視已不存在」，網址變成 /tasks，畫面是預設的任務清單（看得到任務、沒有錯誤訊息、沒有錯誤頁）；
//      之後改任何條件，提示就消失
import { test, expect, checkpoint } from '../support/fixtures';
import { brief, draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';

test('PM4-007 | 已刪除 view 的連結：顯示提示並落在預設畫面，不是錯誤頁', {
  annotation: [{ type: 'case_id', description: 'PM4-007' }, { type: 'requirement_id', description: 'PM4-R9' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const label = `PM4-007-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const task = await draftTask(op, seeded.projectId, `${label} 任務`);
  const made = await op.post<{ id: string }>('/views', { name: label, query: 'state=DONE' });
  expect(made.status, `create view: HTTP ${made.status} ${brief(made.body)}`).toBe(201);
  const id = made.body.id;
  const gone = await op.call('DELETE', `/views/${id}`);
  expect(gone.status, `delete view: HTTP ${gone.status} ${brief(gone.body)}`).toBe(204);

  await webLogin(page, 'operator');
  for (const [name, search] of [['short link', `view=${id}`], ['link with conditions', `view=${id}&state=DONE`], ['not an id', 'view=abc']]) {
    await page.goto(`${engineUrl()}/tasks?${search}`);
    await expect(page.getByTestId('view-missing'), name).toBeVisible();
    await expect(page.getByTestId('view-missing'), name).toContainText('這個檢視已不存在');
    await expect(page, `${name}: the default screen`).toHaveURL(`${engineUrl()}/tasks`);
    await expect(page.getByTestId('tasks-page'), name).toBeVisible();
    await expect(page.getByTestId('tasks-total'), `${name}: the list loaded`).toBeVisible();
    await expect(page.locator(`[data-testid="task-row"][data-task-id="${task.id}"]`), `${name}: the default list, with the newest task`).toBeVisible();
    await expect(page.getByTestId('error-banner'), `${name}: not an error`).toHaveCount(0);
    await expect(page.getByTestId('tasks-error'), name).toHaveCount(0);
    await expect(page.locator('[data-testid="view-item"][data-active="true"]'), `${name}: no view is current`).toHaveCount(0);
  }
  await checkpoint(page, info, '01-missing');

  // 提示在下一個動作後消失
  await page.locator('[data-testid="view-item"][data-view-id="builtin-hold"]').getByTestId('view-link').click();
  await expect(page).toHaveURL(/[?&]view=builtin-hold(&|$)/);
  await expect(page.getByTestId('view-missing')).toHaveCount(0);

  // 「知道了」也可以關掉
  await page.goto(`${engineUrl()}/tasks?view=${id}`);
  await expect(page.getByTestId('view-missing')).toBeVisible();
  await page.getByTestId('view-missing-dismiss').click();
  await expect(page.getByTestId('view-missing')).toHaveCount(0);
  await expect(page).toHaveURL(`${engineUrl()}/tasks`);
});
