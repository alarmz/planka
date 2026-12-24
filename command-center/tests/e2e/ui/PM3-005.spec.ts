// PM3-005 看板：未完成任務超過 200 個且集中在一個階段時，其他階段與警示列的任務仍然畫得出來；完成欄改排序仍是最近更新的 20 個
// (FIX-X1: PM-RX1 #1、#5; PM-3 R1, R3, R8; extension case, not in the frozen catalog: dev regression).
// Given 一個專案有 205 個草稿（最近更新）、較舊的 1 個「執行中」與 1 個「需處理」，以及 21 個「完成」
// When operator 打開這個專案的看板，展開警示列；再把排序改成「最近更新（反向）」
// Then 「規劃」欄數字是 205、畫 50 張並顯示「還有 155 個」；那一個較舊的任務以卡片出現在它的狀態所屬的欄（不是只剩「還有 1 個」），
//      警示列展開後看得到那一張卡片；完成欄在反向排序下仍是最近更新的 20 個（由舊到新），最新完成的那一個還在，
//      「在清單檢視看全部」的連結保留排序
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { test, expect, checkpoint } from '../support/fixtures';
import { ROOT, engineLogin, engineUrl, envFilePath, seedBoard, webLogin } from '../support/s1';
import type { Page } from '@playwright/test';

const STAGES: [string, string[]][] = [['planning', ['DRAFT', 'WAIT_APPROVAL', 'HOLD']], ['queued', ['BLOCKED', 'READY']],
  ['dev', ['LEASED', 'RUNNING', 'RECOVERY_PENDING']], ['check', ['REVIEW_QUEUED', 'REVIEWING', 'VALIDATION_QUEUED', 'VALIDATING']],
  ['merge', ['MERGE_PENDING']], ['done', ['DONE']]];
const ALERT = ['NEEDS_ATTENTION', 'FAILED'];
type Group = { key: string; label: string; count: number };
type TaskList = { items: { id: string; state: string }[]; total: number; groups?: Group[] };

/** Tasks in a chosen state and at a chosen time, written into the TEST stack's DB through cc_testkit.dbw (PM-CONTRACT §1.4);
 *  the same way as PM3-001. `minutesAgo` of the first row; each next row is one second newer. */
function seedTasks(projectId: string, rows: { state: string; title: string }[], minutesAgo: number): string[] {
  const params: Record<string, string> = { pid: projectId };
  const ids = rows.map(() => randomUUID());
  const start = Date.now() - minutesAgo * 60_000;
  const values = rows.map((r, i) => {
    Object.assign(params, { [`id${i}`]: ids[i], [`title${i}`]: r.title, [`state${i}`]: r.state, [`at${i}`]: new Date(start + i * 1000).toISOString() });
    return `(:'id${i}', :'pid', :'title${i}', 'dev', 's1-default', :'state${i}', :'at${i}'::timestamptz, :'at${i}'::timestamptz)`;
  });
  const sql = `insert into engine.tasks (id, project_id, title, capability, acceptance_policy, state, created_at, updated_at) values ${values.join(', ')};`;
  execFileSync(path.join(ROOT, '.venv/bin/python'), ['-c',
    'import json, sys\nfrom cc_testkit import dbw\ndbw.execute(sys.argv[1], **json.loads(sys.argv[2]))', `begin;\n${sql}\ncommit;`,
    JSON.stringify(params)], { cwd: ROOT, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONPATH: 'tools', CC_ENV_FILE: envFilePath() } });
  return ids;
}

const column = (page: Page, stage: string) => page.locator(`[data-testid=board-column][data-stage="${stage}"]`);

test('PM3-005 | 看板：超過 200 個未完成任務、完成欄改排序', {
  annotation: [{ type: 'case_id', description: 'PM3-005' }, { type: 'requirement_id', description: 'PM3-R1' },
    { type: 'requirement_id', description: 'PM3-R3' }, { type: 'requirement_id', description: 'PM3-R8' }],
}, async ({ page, request }, info) => {
  test.setTimeout(300_000);
  const label = `PM3-005-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  // older than every draft: past the 200 rows the open stages share in the board's first request
  const [runningId, attentionId] = seedTasks(seeded.projectId, [{ state: 'RUNNING', title: `${label} 較舊的執行中` },
    { state: 'NEEDS_ATTENTION', title: `${label} 較舊的需處理` }], 600);
  seedTasks(seeded.projectId, Array.from({ length: 205 }, (_, i) => ({ state: 'DRAFT', title: `${label} 草稿 ${String(i + 1).padStart(3, '0')}` })), 300);
  seedTasks(seeded.projectId, Array.from({ length: 21 }, (_, i) => ({ state: 'DONE', title: `${label} 完成 ${String(i + 1).padStart(2, '0')}` })), 200);
  const first = await op.ok<TaskList>(`/tasks?project_id=${seeded.projectId}&group_by=state&limit=200`);
  expect(first.total, 'precondition: 2 + 205 + 21 tasks').toBe(228);

  await webLogin(page, 'operator');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${engineUrl()}/tasks?layout=board&project_id=${seeded.projectId}`);
  await expect(page.getByTestId('board')).toBeVisible();

  // R1: the crowded column says how many it has and draws 50
  const planning = column(page, 'planning');
  await expect(planning).toHaveAttribute('data-count', '205');
  await expect(planning.getByTestId('board-card')).toHaveCount(50);
  await expect(planning.getByTestId('board-more')).toHaveText('還有 155 個');

  // R1, R3: the two older tasks are cards (the Engine may have moved a seeded task on: the card follows the task)
  const place = async (id: string) => {
    const state = (await op.task(id)).state;
    return { state, stage: STAGES.find(([, s]) => s.includes(state))?.[0] ?? null, alert: ALERT.includes(state) };
  };
  const toggle = page.getByTestId('board-alert-toggle');
  let opened = false;
  for (const id of [runningId, attentionId]) {
    const p = await place(id);
    expect(p.stage !== null || p.alert, `precondition: ${p.state} is on the board`).toBe(true);
    if (p.stage) {
      const col = column(page, p.stage);
      await expect(col.locator(`[data-task-id="${id}"]`), `the ${p.state} task is drawn in ${p.stage}, not only counted`).toHaveAttribute('data-state', p.state);
      if (p.stage !== 'planning') await expect(col.getByTestId('board-more'), `${p.stage}: nothing is left out`).toHaveCount(0);
    } else {
      if (!opened) { await toggle.click(); opened = true; }
      await expect(page.getByTestId('board-alert-cards').locator(`[data-task-id="${id}"]`), `the ${p.state} task is a card of the alert row`).toBeVisible();
      await expect(page.getByTestId('board-alert-more'), 'the alert row leaves nothing out').toHaveCount(0);
    }
  }
  await checkpoint(page, info, '01-older-tasks-are-cards');
  // still there after the next refresh (the extra reads are repeated with every refresh)
  await page.waitForResponse((r) => r.url().includes('/api/v1/tasks?') && r.url().includes('limit=200') && r.status() === 200);
  await page.waitForTimeout(500);
  for (const id of [runningId, attentionId]) await expect(page.locator(`[data-testid=board-card][data-task-id="${id}"]`)).toHaveCount(1);

  // R8: 完成 under another sort is still the 20 most recently updated, now oldest first
  const newest = (await op.ok<TaskList>(`/tasks?project_id=${seeded.projectId}&state=DONE&limit=20`)).items.map((t) => t.id);
  expect(newest).toHaveLength(20);
  const done = column(page, 'done');
  await expect(done).toHaveAttribute('data-count', '21');
  expect(await done.getByTestId('board-card').evaluateAll((els) => els.map((e) => e.getAttribute('data-task-id'))), 'default sort: newest first').toEqual(newest);
  await page.goto(`${engineUrl()}/tasks?layout=board&project_id=${seeded.projectId}&sort=-updated_at`);
  await expect(done.getByTestId('board-card')).toHaveCount(20);
  const reversed = await done.getByTestId('board-card').evaluateAll((els) => els.map((e) => e.getAttribute('data-task-id')));
  expect(reversed, 'the same 20, oldest update first').toEqual([...newest].reverse());
  expect(reversed, 'the most recently finished task did not drop out').toContain(newest[0]);
  await expect(done.getByTestId('board-done-all')).toHaveAttribute('href', `/tasks?project_id=${seeded.projectId}&sort=-updated_at&state=DONE`);
  await checkpoint(page, info, '02-done-reversed');
});
