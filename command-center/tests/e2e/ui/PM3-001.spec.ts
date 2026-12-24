// PM3-001 任務頁看板：六個階段欄、警示列、不顯示已取消、完成欄只顯示 20 個、1024px 不橫向捲動 (PM-3 R1, R3, R4, R8, R10;
// ADR-0028 §2; extension case, not in the frozen catalog: dev regression).
// Given 一個專案，18 種狀態各有一個任務，另外還有 24 個「完成」的任務（共 25 個完成）
// When operator 打開任務頁並切到看板；展開上方的警示列；把視窗縮到 1024px；點「完成」欄底部的「在清單檢視看全部」；
//      另外用「狀態：可派工」篩選看一次沒有異常任務的看板
// Then 依序出現 規劃、待開始、開發、審查與驗證、等待合併、完成 六欄，每張卡片都在它的狀態所屬的欄，欄標題的數字等於
//      GET /tasks 回報的該階段任務數；「需處理」「失敗」不在任何一欄，而在上方警示列「2 個任務需要處理」，展開看得到兩張卡片；
//      「取消中」「已取消」的任務不在看板上；「完成」欄只有 20 張卡片與「在清單檢視看全部」，連結帶專案與「狀態：完成」篩選，
//      點了在清單看到全部 25 個；1024px 寬時六欄都在畫面內、等寬，沒有整頁橫向捲動；沒有異常任務時警示列不存在
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { test, expect, checkpoint } from '../support/fixtures';
import { ROOT, engineLogin, engineUrl, envFilePath, seedBoard, webLogin } from '../support/s1';
import type { Page } from '@playwright/test';

const STAGES: [string, string, string[]][] = [
  ['planning', '規劃', ['DRAFT', 'WAIT_APPROVAL', 'HOLD']], ['queued', '待開始', ['BLOCKED', 'READY']],
  ['dev', '開發', ['LEASED', 'RUNNING', 'RECOVERY_PENDING']],
  ['check', '審查與驗證', ['REVIEW_QUEUED', 'REVIEWING', 'VALIDATION_QUEUED', 'VALIDATING']],
  ['merge', '等待合併', ['MERGE_PENDING']], ['done', '完成', ['DONE']]];
const ALERT = ['NEEDS_ATTENTION', 'FAILED'];
const HIDDEN = ['CANCEL_REQUESTED', 'CANCELED'];
type Group = { key: string; label: string; count: number };
type TaskList = { items: { id: string; state: string }[]; total: number; groups: Group[] };

/** Tasks in a chosen state, written straight into the TEST stack's DB through cc_testkit.dbw (PM-CONTRACT §1.4): the board only
 *  shows states, and bringing a real task into each of the 18 needs runners, reviews and merges that this case is not about. */
function dbw(sql: string, params: Record<string, string>) {
  execFileSync(path.join(ROOT, '.venv/bin/python'), ['-c',
    'import json, sys\nfrom cc_testkit import dbw\ndbw.execute(sys.argv[1], **json.loads(sys.argv[2]))', `begin;\n${sql}\ncommit;`,
    JSON.stringify(params)], { cwd: ROOT, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONPATH: 'tools', CC_ENV_FILE: envFilePath() } });
}
function seedTasks(projectId: string, rows: { state: string; title: string }[]): string[] {
  const params: Record<string, string> = { pid: projectId };
  const ids = rows.map(() => randomUUID());
  const values = rows.map((r, i) => {
    // one minute apart, the last row the newest: 「最近更新」 has one answer
    Object.assign(params, { [`id${i}`]: ids[i], [`title${i}`]: r.title, [`state${i}`]: r.state, [`at${i}`]: new Date(Date.now() - (rows.length - i) * 60_000).toISOString() });
    return `(:'id${i}', :'pid', :'title${i}', 'dev', 's1-default', :'state${i}', :'at${i}'::timestamptz, :'at${i}'::timestamptz)`;
  });
  dbw(`insert into engine.tasks (id, project_id, title, capability, acceptance_policy, state, created_at, updated_at) values ${values.join(', ')};`, params);
  return ids;
}

const column = (page: Page, stage: string) => page.locator(`[data-testid=board-column][data-stage="${stage}"]`);
const card = (page: Page, id: string) => page.locator(`[data-testid=board-card][data-task-id="${id}"]`);
const overflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test('PM3-001 | 看板：六個階段欄、警示列、完成欄 20 個與 1024px', {
  annotation: [{ type: 'case_id', description: 'PM3-001' }, { type: 'requirement_id', description: 'PM3-R1' },
    { type: 'requirement_id', description: 'PM3-R3' }, { type: 'requirement_id', description: 'PM3-R4' },
    { type: 'requirement_id', description: 'PM3-R8' }, { type: 'requirement_id', description: 'PM3-R10' }],
}, async ({ page, request }, info) => {
  test.setTimeout(240_000);
  const label = `PM3-001-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const states = [...STAGES.flatMap(([, , s]) => s), ...ALERT, ...HIDDEN];
  expect(states, 'precondition: the 18 states').toHaveLength(18);
  const ids = seedTasks(seeded.projectId, states.map((s) => ({ state: s, title: `${label} ${s}` })));
  const byState = Object.fromEntries(states.map((s, i) => [s, ids[i]]));
  seedTasks(seeded.projectId, Array.from({ length: 24 }, (_, i) => ({ state: 'DONE', title: `${label} 完成 ${String(i + 1).padStart(2, '0')}` })));
  const api = () => op.ok<TaskList>(`/tasks?project_id=${seeded.projectId}&group_by=state&limit=200`);
  const stageCount = (list: TaskList, s: string[]) => list.groups.filter((g) => s.includes(g.key)).reduce((n, g) => n + g.count, 0);
  expect((await api()).total, 'precondition: 18 + 24 tasks').toBe(42);

  // from the list to the board with the toolbar's switch
  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/tasks?project_id=${seeded.projectId}`);
  await expect(page.getByTestId('tasks-list')).toBeVisible();
  await page.getByTestId('tasks-layout-board').click();
  await expect(page).toHaveURL(/[?&]layout=board(&|$)/);
  await expect(page.getByTestId('board')).toBeVisible();
  await expect(page.getByTestId('tasks-list')).toHaveCount(0);
  await expect(page.getByTestId('tasks-layout-board')).toHaveAttribute('aria-pressed', 'true');

  // R1: six columns in order, name and number; every card in the column of its state
  const columns = page.getByTestId('board-column');
  await expect(columns).toHaveCount(6);
  expect(await columns.evaluateAll((els) => els.map((e) => e.getAttribute('data-stage')))).toEqual(STAGES.map(([k]) => k));
  expect(await page.getByTestId('board-column-label').allTextContents()).toEqual(STAGES.map(([, l]) => l));
  const now = await api();
  for (const [key, , s] of STAGES) {
    await expect(column(page, key), `${key}: the header number is the number of tasks in that stage`).toHaveAttribute('data-count', String(stageCount(now, s)));
    await expect(column(page, key).getByTestId('board-column-count')).toHaveText(String(stageCount(now, s)));
    const shown = await column(page, key).getByTestId('board-card').evaluateAll((els) => els.map((e) => e.getAttribute('data-state')!));
    expect(shown.filter((x) => !s.includes(x)), `${key}: only its own states`).toEqual([]);
  }
  for (const [key, , s] of STAGES) {
    for (const st of s) {
      const t = (await op.task(byState[st])).state; // the Engine may have moved a seeded task on: the card follows the task
      const stage = STAGES.find(([, , ss]) => ss.includes(t))?.[0];
      if (stage) await expect(column(page, stage).locator(`[data-task-id="${byState[st]}"]`), `${st} task in ${stage}`).toHaveAttribute('data-state', t);
      if (t === st) await expect(column(page, key).locator(`[data-task-id="${byState[st]}"]`)).toHaveCount(1);
    }
  }
  await expect(card(page, byState.RUNNING).getByTestId('board-card-state'), 'a column holds several states: the card says which').toHaveText('執行中');
  await expect(card(page, byState.RUNNING).getByTestId('board-card-project')).not.toHaveText('');
  await expect(card(page, byState.RUNNING).getByTestId('board-card-priority')).toHaveText(/^P[0-4]$/);
  await expect(page.getByTestId('tasks-total'), 'cancelled tasks are not counted on the board').toHaveAttribute('data-count', String(now.total - stageCount(now, HIDDEN)));
  await checkpoint(page, info, '01-board');

  // R3: the alert row above the columns, with the number; expanding shows the cards
  const alert = page.getByTestId('board-alert');
  const alerts = stageCount(now, ALERT);
  expect(alerts, 'precondition: 需處理 and 失敗 tasks exist').toBeGreaterThanOrEqual(2);
  await expect(alert).toHaveAttribute('data-count', String(alerts));
  await expect(page.getByTestId('board-alert-text')).toHaveText(`${alerts} 個任務需要處理`);
  const alertBox = await alert.boundingBox(), firstColumn = await columns.first().boundingBox();
  expect(alertBox!.y + alertBox!.height, 'above the columns').toBeLessThanOrEqual(firstColumn!.y);
  const toggle = page.getByTestId('board-alert-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  for (const s of ALERT) await expect(card(page, byState[s]), 'not a stage: not in a column, not shown until expanded').toHaveCount(0);
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  for (const s of ALERT) await expect(page.getByTestId('board-alert-cards').locator(`[data-task-id="${byState[s]}"]`)).toBeVisible();
  await expect(page.getByTestId('board-alert-cards').locator(`[data-task-id="${byState.NEEDS_ATTENTION}"]`).getByTestId('board-card-state')).toHaveText('需處理');
  await checkpoint(page, info, '02-alert-open');
  // the row stays open across a refresh of the data (5 s)
  await page.waitForResponse((r) => r.url().includes('/api/v1/tasks?') && r.url().includes('limit=200') && r.status() === 200);
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await toggle.click();
  await expect(page.getByTestId('board-alert-cards')).toHaveCount(0);

  // R4: cancelled tasks are nowhere on the board
  for (const s of HIDDEN) await expect(page.locator(`[data-task-id="${byState[s]}"]`), `${s} is not on the board`).toHaveCount(0);
  expect(await page.getByTestId('board-card').evaluateAll((els) => els.map((e) => e.getAttribute('data-state')!).filter((s) => ['CANCEL_REQUESTED', 'CANCELED'].includes(s))))
    .toEqual([]);

  // R10: 1024px — six columns on screen, equal, no page scroll
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.waitForTimeout(300);
  expect(await overflow(page), 'no horizontal page scroll @1024').toBeLessThanOrEqual(0);
  const boxes = await columns.evaluateAll((els) => els.map((e) => { const r = e.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width }; }));
  for (const b of boxes) {
    expect(b.left, 'inside the window').toBeGreaterThanOrEqual(0);
    expect(b.right).toBeLessThanOrEqual(1024);
    expect(Math.abs(b.width - boxes[0].width), 'equal widths').toBeLessThanOrEqual(1);
  }
  await toggle.click(); // also with the alert cards open
  expect(await overflow(page), 'no horizontal page scroll @1024 with the alert open').toBeLessThanOrEqual(0);
  await checkpoint(page, info, '03-1024px');
  await toggle.click();
  await page.setViewportSize({ width: 1440, height: 900 });

  // R8: 完成 shows 20 and the link to the whole list, with the filters of the page
  const done = column(page, 'done');
  await expect(done).toHaveAttribute('data-count', '25');
  await expect(done.getByTestId('board-card')).toHaveCount(20);
  const newest = (await op.ok<TaskList>(`/tasks?project_id=${seeded.projectId}&state=DONE&limit=20`)).items.map((t) => t.id);
  expect(await done.getByTestId('board-card').evaluateAll((els) => els.map((e) => e.getAttribute('data-task-id'))), 'the newest 20, newest first').toEqual(newest);
  const all = done.getByTestId('board-done-all');
  await expect(all).toHaveText('在清單檢視看全部');
  await expect(all).toHaveAttribute('href', `/tasks?project_id=${seeded.projectId}&state=DONE`);
  for (const [key] of STAGES.slice(0, 5)) await expect(column(page, key).getByTestId('board-more'), `${key}: nothing more to show`).toHaveCount(0);
  await all.click();
  await expect(page).toHaveURL(`${engineUrl()}/tasks?project_id=${seeded.projectId}&state=DONE`);
  await expect(page.getByTestId('tasks-total')).toHaveText('共 25 個任務');
  await expect(page.getByTestId('task-row')).toHaveCount(25);
  await expect(page.locator('[data-testid=filter-chip][data-field=state]')).toContainText('狀態：完成');
  await page.goBack();
  await expect(page.getByTestId('board'), 'back returns to the board').toBeVisible();

  // R3: nothing to warn about → the row is not there
  await page.goto(`${engineUrl()}/tasks?layout=board&project_id=${seeded.projectId}&state=READY`);
  await expect(page.getByTestId('board')).toBeVisible();
  await expect(page.getByTestId('board-alert')).toHaveCount(0);
  await expect(column(page, 'done')).toHaveAttribute('data-count', '0');
  await expect(column(page, 'done').getByTestId('board-column-empty')).toHaveText('沒有任務');
});
