// PM8-011 Space 預覽：第一次讀取失敗時看得到錯誤與重試，不會默默少掉提問或一直顯示「…」；里程碑改名會更新
// (PM-8 R7, R8, R9; FIX-X4 / PM-RX4 #4; extension case, not in the frozen catalog: dev regression). Needs X1's mount of <PeekPanel>.
// Given operator 有權限的專案裡有一個掛在里程碑「M1」的任務；測試讓 GET /projects 第一次失敗；讓任務帶一個未回答提問的 id，
//       而 GET /tasks/<id>/questions 第一次失敗
// When operator 在任務清單聚焦那一列按 Space，按各處的「重試」；之後另一個工作階段把里程碑改名為「M1 改名」
// Then 專案欄顯示「無法載入」與重試，重試後顯示專案名稱；提問區顯示「無法載入提問」與重試，重試後顯示問題文字與「前往回答」；
//      里程碑欄在輪詢後顯示新名稱；面板裡始終只有關閉、開啟、重試這類控制項，沒有送出任何寫入請求
import { test, expect, checkpoint } from '../support/fixtures';
import { brief, draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import type { Route } from '@playwright/test';

const fail = (route: Route) => route.fulfill({ status: 503, contentType: 'application/json',
  body: JSON.stringify({ code: 'unavailable', message: 'test: injected failure' }) });
const QUESTION_ID = '00000000-0000-4000-8000-0000000000aa';

test('PM8-011 | 預覽：首次失敗、重試與里程碑改名', {
  annotation: [{ type: 'case_id', description: 'PM8-011' }, { type: 'requirement_id', description: 'PM8-R7' },
    { type: 'requirement_id', description: 'PM8-R8' }, { type: 'requirement_id', description: 'PM8-R9' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(240_000);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 503/, 'the test answers some reads with 503 on purpose');
  const label = `PM8-011-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const task = await draftTask(op, seeded.projectId, `${label} 任務`);
  const created = await op.post(`/projects/${seeded.projectId}/milestones`, { name: 'M1' });
  expect(created.status, `create milestone: HTTP ${created.status} ${brief(created.body)}`).toBe(201);
  const put = await op.call('PUT', `/tasks/${task.id}/milestone`, { data: { milestone_id: created.body.id }, idempotent: true });
  expect(put.status, `set milestone: HTTP ${put.status} ${brief(put.body)}`).toBe(200);

  // the task names an open question (as a NEEDS_ATTENTION task would); its question list fails the first time
  await page.route((url) => url.pathname === `/api/v1/tasks/${task.id}`, async (route) => {
    const r = await route.fetch();
    await route.fulfill({ response: r, json: { ...(await r.json()), open_question_id: QUESTION_ID } });
  });
  let questionsFail = true;
  await page.route((url) => url.pathname === `/api/v1/tasks/${task.id}/questions`, (route) => (questionsFail ? fail(route)
    : route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ items: [{ id: QUESTION_ID, task_id: task.id,
      state: 'open', prompt: `${label} 要用哪個資料庫？`, kind: 'text', options: [] }] }) })));
  let projectsFail = true;
  await page.route((url) => url.pathname === '/api/v1/projects', (route) => (projectsFail ? fail(route) : route.continue()));
  const writes: string[] = [];
  page.on('request', (r) => { if (!['GET', 'HEAD'].includes(r.method())) writes.push(`${r.method()} ${r.url()}`); });

  await webLogin(page, 'operator');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${engineUrl()}/tasks?project_id=${seeded.projectId}&group=none`);
  const row = page.locator(`tr[data-task-id="${task.id}"]`);
  await row.focus();
  writes.length = 0; // from here on the panel alone is on trial
  await page.keyboard.press(' ');
  const panel = page.getByTestId('peek-panel');
  await expect(panel).toHaveAttribute('data-peek-task', task.id);

  const project = panel.getByTestId('peek-project');
  await expect(project).toContainText('無法載入');
  const questions = panel.getByTestId('peek-questions');
  await expect(questions).toHaveAttribute('data-status', 'error');
  await expect(questions).toContainText('無法載入提問');
  await expect(panel.getByTestId('peek-question'), 'a failed read is not 「no question」').toHaveCount(0);
  await checkpoint(page, info, '01-first-reads-failed');

  const controls = await panel.locator('button, [role=button], input, select, textarea, form').evaluateAll((els) =>
    els.map((e) => e.getAttribute('data-testid') ?? e.tagName));
  expect(controls.filter((c) => !['peek-close', 'peek-open', 'peek-retry'].includes(c)), 'only open / close / retry controls').toEqual([]);

  projectsFail = false;
  await project.getByTestId('peek-retry').click();
  await expect(project).toHaveText(`${label} 看板`); // the Engine project is named after the seeded board

  questionsFail = false;
  await questions.getByTestId('peek-retry').click();
  await expect(questions).toHaveAttribute('data-status', 'ok');
  await expect(panel.getByTestId('peek-question')).toContainText(`${label} 要用哪個資料庫？`);
  await expect(panel.getByTestId('peek-answer')).toHaveAttribute('href', `/tasks/${task.id}#questions`);

  // the milestone is read again while the panel is open: a rename shows up
  await expect(panel.getByTestId('peek-milestone')).toHaveText('M1');
  const renamed = await op.call('PATCH', `/milestones/${created.body.id}`, { data: { name: 'M1 改名' } });
  expect(renamed.status, `rename: HTTP ${renamed.status} ${brief(renamed.body)}`).toBe(200);
  await expect(panel.getByTestId('peek-milestone')).toHaveText('M1 改名', { timeout: 15_000 });
  await checkpoint(page, info, '02-recovered');

  expect(writes, 'the panel never writes').toEqual([]);
});
