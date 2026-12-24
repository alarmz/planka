// PM3-002 任務頁看板：篩選與搜尋在清單與看板之間保留、分組停用並說明原因、卡片不能拖曳、狀態改變後卡片換欄、鍵盤操作
// (PM-3 R2, R5, R6, R7, R9; ADR-0028 §2、§3; extension case, not in the frozen catalog: dev regression).
// Given 一個專案有：執行中「登入頁面」、可派工「登入 API」、可派工「匯出報表」、草稿「通知設定」
// When operator 在清單把分組改成 Agent、篩選「狀態：執行中、可派工」並搜尋「登入」，切到看板，再切回清單；
//      在看板上試著把卡片拖到別欄；另一邊把「登入頁面」從執行中改成等待審查；用 Tab 走過卡片後按 Enter
// Then 切到看板後網址仍帶同樣的篩選與搜尋，看板只有符合的兩張卡片，chip 與搜尋框不變；切回清單也一樣，分組仍是 Agent；
//      看板模式下「分組」下拉停用，並有「看板固定依階段分欄」的說明；拖曳後卡片還在原來的欄、任務狀態不變；
//      狀態改變後 10 秒內卡片從「開發」欄移到「審查與驗證」欄，兩欄的數字跟著變；Tab 依畫面順序一張一張走過卡片，Enter 進入任務
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { test, expect, checkpoint } from '../support/fixtures';
import { ROOT, engineLogin, engineUrl, envFilePath, seedBoard, webLogin } from '../support/s1';
import type { Page } from '@playwright/test';

/** Rows written straight into the TEST stack's DB through cc_testkit.dbw (PM-CONTRACT §1.4): a task in a chosen state, and the
 *  change of state itself — what this case is about is that the board follows the task, not how the Engine got it there. */
function dbw(sql: string, params: Record<string, string>) {
  execFileSync(path.join(ROOT, '.venv/bin/python'), ['-c',
    'import json, sys\nfrom cc_testkit import dbw\ndbw.execute(sys.argv[1], **json.loads(sys.argv[2]))', `begin;\n${sql}\ncommit;`,
    JSON.stringify(params)], { cwd: ROOT, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONPATH: 'tools', CC_ENV_FILE: envFilePath() } });
}
function seedTask(projectId: string, state: string, title: string, minutesAgo: number): string {
  const id = randomUUID();
  dbw(`insert into engine.tasks (id, project_id, title, capability, acceptance_policy, state, created_at, updated_at)
       values (:'id', :'pid', :'title', 'dev', 's1-default', :'state', :'at'::timestamptz, :'at'::timestamptz);`,
  { id, pid: projectId, title, state, at: new Date(Date.now() - minutesAgo * 60_000).toISOString() });
  return id;
}

const column = (page: Page, stage: string) => page.locator(`[data-testid=board-column][data-stage="${stage}"]`);
const card = (page: Page, id: string) => page.locator(`[data-testid=board-card][data-task-id="${id}"]`);
const cardIds = (page: Page) => page.getByTestId('board-card').evaluateAll((els) => els.map((e) => e.getAttribute('data-task-id')!));
const rowIds = (page: Page) => page.getByTestId('task-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-task-id')!).sort());
const stageOf = (page: Page, id: string) => card(page, id).evaluate((el) => el.closest('[data-testid=board-column]')?.getAttribute('data-stage') ?? null);
const focusedTask = (page: Page) => page.evaluate(() => (document.activeElement?.getAttribute('data-testid') === 'board-card'
  ? document.activeElement.getAttribute('data-task-id') : null));

test('PM3-002 | 看板：篩選保留、分組停用、不可拖曳、即時換欄與鍵盤', {
  annotation: [{ type: 'case_id', description: 'PM3-002' }, { type: 'requirement_id', description: 'PM3-R2' },
    { type: 'requirement_id', description: 'PM3-R5' }, { type: 'requirement_id', description: 'PM3-R6' },
    { type: 'requirement_id', description: 'PM3-R7' }, { type: 'requirement_id', description: 'PM3-R9' }],
}, async ({ page, request }, info) => {
  test.setTimeout(240_000);
  const label = `PM3-002-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const running = seedTask(seeded.projectId, 'RUNNING', `${label} 登入頁面`, 4);
  const ready = seedTask(seeded.projectId, 'READY', `${label} 登入 API`, 3);
  const other = seedTask(seeded.projectId, 'READY', `${label} 匯出報表`, 2);
  const draft = seedTask(seeded.projectId, 'DRAFT', `${label} 通知設定`, 1);
  const base = `${engineUrl()}/tasks?project_id=${seeded.projectId}`;

  // the list, with a grouping, a filter and a search
  await webLogin(page, 'operator');
  await page.goto(base);
  await expect(page.getByTestId('task-row')).toHaveCount(4);
  await page.getByTestId('tasks-group').selectOption('agent');
  await page.getByTestId('filter-menu').click();
  await page.locator('[data-testid=filter-field][data-field="state"]').click();
  for (const s of ['RUNNING', 'READY']) await page.locator(`[data-testid=filter-option][data-value="${s}"]`).click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('task-row')).toHaveCount(3);
  const box = page.getByTestId('tasks-search');
  await box.fill('登入');
  await expect(page).toHaveURL(/[?&]q=/);
  await expect(page.getByTestId('task-row')).toHaveCount(2);
  expect(await rowIds(page)).toEqual([running, ready].sort());
  const filters = (url: string) => { const p = new URL(url).searchParams; p.delete('layout'); p.sort(); return p.toString(); };
  const inList = filters(page.url());

  // R5: to the board — same filter, same search, nothing else changed
  await page.getByTestId('tasks-layout-board').click();
  await expect(page).toHaveURL(/[?&]layout=board(&|$)/);
  expect(filters(page.url()), 'the address keeps every condition').toBe(inList);
  await expect(page.getByTestId('board-card')).toHaveCount(2);
  expect((await cardIds(page)).sort()).toEqual([running, ready].sort());
  expect(await stageOf(page, running)).toBe('dev');
  expect(await stageOf(page, ready)).toBe('queued');
  await expect(card(page, other), 'filtered out by the search').toHaveCount(0);
  await expect(card(page, draft), 'filtered out by the state').toHaveCount(0);
  await expect(page.locator('[data-testid=filter-chip][data-field=state]')).toContainText('狀態：執行中、可派工');
  await expect(box).toHaveValue('登入');
  await expect(page.getByTestId('tasks-total')).toHaveText('共 2 個任務');
  await checkpoint(page, info, '01-board-filtered');

  // R6: grouping is off on the board, and says why
  const group = page.getByTestId('tasks-group');
  await expect(group).toBeDisabled();
  await expect(group).toHaveValue('stage');
  await expect(page.getByTestId('tasks-group-hint')).toHaveText(/看板固定依階段分欄/);
  expect(await group.evaluate((el) => el.closest('label')?.getAttribute('title')), 'the reason shows on hover').toMatch(/看板固定依階段分欄/);
  expect(await group.evaluate((el) => document.getElementById(el.getAttribute('aria-describedby') ?? '')?.textContent), 'and is its description')
    .toMatch(/看板固定依階段分欄/);
  await expect(page.getByTestId('tasks-sort'), 'sorting applies to the board too').toBeEnabled();

  // R5: back to the list — the same two rows, the grouping that was chosen before
  await page.getByTestId('tasks-layout-list').click();
  await expect(page).not.toHaveURL(/layout=/);
  expect(filters(page.url())).toBe(inList);
  await expect(page.getByTestId('task-row')).toHaveCount(2);
  expect(await rowIds(page)).toEqual([running, ready].sort());
  await expect(page.getByTestId('tasks-group')).toBeEnabled();
  await expect(page.getByTestId('tasks-group'), 'the list\'s grouping survived the board').toHaveValue('agent');
  await expect(page.getByTestId('tasks-list')).toHaveAttribute('data-group', 'agent');
  await page.goBack();
  await expect(page.getByTestId('board'), 'the switch is a step of the history').toBeVisible();

  // the whole project on the board for the rest
  await page.goto(`${base}&layout=board`);
  await expect(page.getByTestId('board-card')).toHaveCount(4);

  // R7: a card cannot be dragged
  const dragged = card(page, running);
  await expect(dragged).toHaveAttribute('draggable', 'false');
  expect(await dragged.evaluate((el) => getComputedStyle(el).cursor), 'the pointer does not promise dragging').not.toMatch(/grab|move/);
  const before = await dragged.boundingBox();
  const target = await column(page, 'done').boundingBox();
  await page.mouse.move(before!.x + before!.width / 2, before!.y + 12);
  await page.mouse.down();
  await page.mouse.move(target!.x + target!.width / 2, target!.y + 60, { steps: 12 });
  await page.mouse.up();
  await dragged.dragTo(column(page, 'done'), { force: true }).catch(() => undefined); // the HTML5 way as well; refusing it is the point
  await expect(page, 'a drag is not a click either way: still on the board').toHaveURL(/layout=board/);
  await expect(page.getByTestId('board')).toBeVisible();
  expect(await stageOf(page, running), 'the card is where it was').toBe('dev');
  await expect(column(page, 'done').getByTestId('board-card')).toHaveCount(0);
  const after = await card(page, running).boundingBox();
  expect(Math.abs(after!.x - before!.x) + Math.abs(after!.y - before!.y), 'same position').toBeLessThanOrEqual(1);
  expect((await op.task(running)).state, 'the task did not change').toBe('RUNNING');

  // R2: the task goes from 執行中 to 等待審查 → within 10 s the card is in 審查與驗證; the keyboard stays on it
  await expect(column(page, 'dev')).toHaveAttribute('data-count', '1');
  await expect(column(page, 'check')).toHaveAttribute('data-count', '0');
  await card(page, running).focus();
  dbw(`update engine.tasks set state = 'REVIEW_QUEUED', updated_at = now() where id = :'id';`, { id: running });
  await expect(column(page, 'check').locator(`[data-task-id="${running}"]`)).toHaveAttribute('data-state', 'REVIEW_QUEUED', { timeout: 10_000 });
  await expect(column(page, 'dev').locator(`[data-task-id="${running}"]`)).toHaveCount(0);
  await expect(card(page, running).getByTestId('board-card-state')).toHaveText('等待審查');
  await expect(column(page, 'dev')).toHaveAttribute('data-count', '0');
  await expect(column(page, 'check')).toHaveAttribute('data-count', '1');
  expect(await focusedTask(page), 'the card that moved still has the keyboard focus').toBe(running);
  await checkpoint(page, info, '02-moved-column');

  // R9: Tab walks the cards in the order of the screen; Enter opens the task
  const order = await cardIds(page);
  expect(order).toHaveLength(4);
  await page.getByTestId('filter-clear').focus(); // the last control before the board (no alert row in this project)
  for (const id of order) {
    await page.keyboard.press('Tab');
    expect(await focusedTask(page), 'one Tab, the next card').toBe(id);
  }
  await page.keyboard.press('Shift+Tab');
  expect(await focusedTask(page)).toBe(order[2]);
  const outline = await card(page, order[2]).evaluate((el) => getComputedStyle(el).outlineStyle);
  expect(outline, 'the focused card has a visible outline').not.toBe('none');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`${engineUrl()}/tasks/${order[2]}`);
  await expect(page.getByTestId('task-head')).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('board')).toBeVisible();
  await card(page, order[0]).getByTestId('board-card-link').click(); // and the mouse
  await expect(page).toHaveURL(`${engineUrl()}/tasks/${order[0]}`);
});
