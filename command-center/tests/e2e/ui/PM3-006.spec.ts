// PM3-006 直接開啟內建檢視的短連結：任務頁等網址補齊條件後才查詢，網址、篩選 chip 與清單一致
// (FIX-X1: PM-RX1 #3、PM-RX2 #1 在任務頁這一側; PM-CONTRACT §4.1 網址規則; extension case, not in the frozen catalog: dev regression).
// 側欄（views.tsx，X2）負責把短連結補成完整網址；這個案例驗的是任務頁跟著補齊後的網址走，而且沒有先用缺條件的網址查一次。
// Given 一個專案有一個草稿任務與一個完成的任務
// When operator 在新分頁直接開 /tasks?view=builtin-done（最近完成），並等到下一次資料更新
// Then 網址被補成帶 state=DONE 與 view=builtin-done；chip 是「狀態：完成」；清單每一列都是完成、沒有那個草稿任務；
//      整個過程任務頁沒有發出缺少 state=DONE 的清單查詢
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { test, expect, checkpoint } from '../support/fixtures';
import { ROOT, draftTask, engineLogin, engineUrl, envFilePath, seedBoard, webLogin } from '../support/s1';

/** One finished task, written into the TEST stack's DB through cc_testkit.dbw (PM-CONTRACT §1.4), updated just now. */
function seedDone(projectId: string, title: string): string {
  const id = randomUUID();
  const sql = 'insert into engine.tasks (id, project_id, title, capability, acceptance_policy, state, created_at, updated_at) '
    + "values (:'id', :'pid', :'title', 'dev', 's1-default', 'DONE', now(), now());";
  execFileSync(path.join(ROOT, '.venv/bin/python'), ['-c',
    'import json, sys\nfrom cc_testkit import dbw\ndbw.execute(sys.argv[1], **json.loads(sys.argv[2]))', `begin;\n${sql}\ncommit;`,
    JSON.stringify({ id, pid: projectId, title })], { cwd: ROOT, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONPATH: 'tools', CC_ENV_FILE: envFilePath() } });
  return id;
}

test('PM3-006 | 內建檢視的短連結：任務頁與網址同步', {
  annotation: [{ type: 'case_id', description: 'PM3-006' }, { type: 'requirement_id', description: 'PM4-R8' },
    { type: 'requirement_id', description: 'PM4-R13' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const label = `PM3-006-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const draft = await draftTask(op, seeded.projectId, `${label} 草稿`);
  const doneId = seedDone(seeded.projectId, `${label} 完成`);

  await webLogin(page, 'operator');
  // every request for the list of tasks the page makes (the filter choices ask with limit=1 and are not the list)
  const listRequests: string[] = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.pathname.endsWith('/api/v1/tasks') && u.searchParams.get('limit') !== '1') listRequests.push(u.search);
  });

  await page.goto(`${engineUrl()}/tasks?view=builtin-done`); // a cold load: nothing of the page is mounted yet
  await expect(page, 'the short link is completed').toHaveURL(/[?&]state=DONE(&|$)/);
  await expect(page).toHaveURL(/[?&]view=builtin-done(&|$)/);
  await expect(page.locator('[data-testid=filter-chip][data-field=state]')).toContainText('狀態：完成');
  await expect(page.getByTestId('task-row').first()).toBeVisible();
  const states = await page.getByTestId('task-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-state')));
  expect(states.filter((s) => s !== 'DONE'), 'the list is what the address says: only 完成').toEqual([]);
  await expect(page.locator(`[data-testid=task-row][data-task-id="${doneId}"]`), 'the newest finished task').toBeVisible();
  await expect(page.locator(`[data-testid=task-row][data-task-id="${draft.id}"]`), 'the draft is not listed').toHaveCount(0);
  expect(listRequests.length, 'the list was asked for').toBeGreaterThan(0);
  expect(listRequests.filter((q) => !q.includes('state=DONE')), 'never asked without the view\'s conditions').toEqual([]);
  await checkpoint(page, info, '01-short-link');

  // after a refresh of the data the page still follows the address
  await page.waitForResponse((r) => r.url().includes('/api/v1/tasks?') && r.url().includes('state=DONE') && r.status() === 200);
  await expect(page.locator(`[data-testid=task-row][data-task-id="${draft.id}"]`)).toHaveCount(0);
  expect(listRequests.filter((q) => !q.includes('state=DONE'))).toEqual([]);
});
