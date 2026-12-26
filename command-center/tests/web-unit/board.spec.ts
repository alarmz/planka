// X1 (PM-3 看板; PM-7 R12 on the task list): what needs no browser and no Engine. The board's rules are pure functions of
// web/src/viewstate.ts; web/src/board.tsx and two controls are rendered to static markup (react-dom/server, already a
// dependency). The full flows are tests/e2e/ui/PM3-*.spec.ts and PM7-1*.spec.ts (run by the integrator).
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ALERT_STATES, FLOW_ORDER, HIDDEN_STATES, STAGES } from '../../web/src/stages';
import { BOARD_ACTIVE_STATES, BOARD_COLUMN_SHOWN, BOARD_DONE_SHOWN, boardData, boardModel, boardPlace, boardQueries, boardTopUps, COLUMNS,
  DEFAULT_COLUMNS, DEFAULT_VIEW, GROUP_CHOICES, milestoneOptions, parseColumns, parseView, sortTasks, tasksQuery, viewToSearch, type TaskItem,
  type TaskPage } from '../../web/src/viewstate';
// The root tsconfig (which type-checks tests/) has no `jsx` option, so it cannot read a .tsx module (TS6142); web/src itself is
// type-checked by `npx tsc -p web`. These imports are therefore untyped here.
// @ts-ignore TS6142
import { Board } from '../../web/src/board';
// @ts-ignore TS6142
import { Menu, SelectField } from '../../web/src/controls';

const ROOT = path.resolve(__dirname, '../..');
const P1 = '11111111-1111-4111-8111-111111111111';
const M1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const M2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const noop = () => undefined;
let seq = 0;
const task = (state: string, over: Partial<TaskItem> = {}): TaskItem => ({ id: `t${++seq}`, project_id: P1, title: `任務 ${seq}`, state, priority: 2,
  project_name: 'Alpha', agent_id: null, agent_unix_user: null, milestone_id: null, ...over } as TaskItem);
const many = (state: string, n: number) => Array.from({ length: n }, () => task(state));
const board = (items: TaskItem[], extra: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(Board, { items, go: noop, onPeek: noop, ...extra }));
const count = (html: string, needle: string) => html.split(needle).length - 1;

// ---------------------------------------------------------------- PM-3

test('PM3-R11 | every one of the 18 states is in exactly one place: a stage, the alert row or "not shown"', () => {
  expect(FLOW_ORDER).toHaveLength(18);
  const places = [...STAGES.flatMap((s) => s.states), ...ALERT_STATES, ...HIDDEN_STATES];
  expect([...places].sort(), 'no state twice, none missing, none unknown').toEqual([...FLOW_ORDER].sort());
  for (const s of FLOW_ORDER) {
    const p = boardPlace(s);
    expect(p, `${s} has a place`).not.toBeNull();
    const n = Number(STAGES.some((g) => g.states.includes(s))) + Number(ALERT_STATES.includes(s)) + Number(HIDDEN_STATES.includes(s));
    expect(n, `${s} is in exactly one place`).toBe(1);
  }
  expect(boardPlace('NOT_A_STATE'), 'an unknown state has no place (it is not silently put in a column)').toBeNull();
});

test('PM3-R11 | the states are the Engine\'s and the page\'s: a state added there fails here until it is given a place', () => {
  const upper = (text: string) => [...text.matchAll(/["']?([A-Z][A-Z_]+)["']?/g)].map((m) => m[1]);
  const py = fs.readFileSync(path.join(ROOT, 'engine/cc_engine/domain/stages.py'), 'utf8');
  const flow = /FLOW_ORDER: Final = \(([^)]*)\)/.exec(py);
  expect(flow, 'FLOW_ORDER found in stages.py').not.toBeNull();
  expect(upper(flow![1]), 'engine/cc_engine/domain/stages.py FLOW_ORDER').toEqual([...FLOW_ORDER]);
  const tsx = fs.readFileSync(path.join(ROOT, 'web/src/common.tsx'), 'utf8');
  const labels = /STATE_LABEL: Record<string, string> = \{([^}]*)\}/.exec(tsx);
  expect(labels, 'STATE_LABEL found in common.tsx').not.toBeNull();
  const keys = [...labels![1].matchAll(/([A-Z][A-Z_]+):/g)].map((m) => m[1]);
  expect(keys.sort(), 'web/src/common.tsx STATE_LABEL').toEqual([...FLOW_ORDER].sort());
});

test('PM3-R1 | the six stage columns in order; each task in the column of its state; the header number is the server\'s count', () => {
  const table: [string, string, string[]][] = [
    ['planning', '規劃', ['DRAFT', 'WAIT_APPROVAL', 'HOLD']], ['queued', '待開始', ['BLOCKED', 'READY']],
    ['dev', '開發', ['LEASED', 'RUNNING', 'RECOVERY_PENDING']],
    ['check', '審查與驗證', ['REVIEW_QUEUED', 'REVIEWING', 'VALIDATION_QUEUED', 'VALIDATING']],
    ['merge', '等待合併', ['MERGE_PENDING']], ['done', '完成', ['DONE']]];
  const items = table.flatMap(([, , states]) => states.map((s) => task(s)));
  const m = boardModel(items);
  expect(m.columns.map((c) => [c.key, c.label, c.states])).toEqual(table);
  for (const c of m.columns) {
    expect(c.cards.map((t) => t.state), c.key).toEqual(c.states);
    expect(c.count, 'without server counts: the cards').toBe(c.states.length);
    expect(c.rest).toBe(0);
  }
  expect(m.total).toBe(14);
  // the server's whole-result counts win over what happens to be loaded
  const counted = boardModel([task('RUNNING'), task('READY')], { RUNNING: 3, LEASED: 2, READY: 1, DONE: 40, FAILED: 1 });
  expect(Object.fromEntries(counted.columns.map((c) => [c.key, c.count]))).toEqual({ planning: 0, queued: 1, dev: 5, check: 0, merge: 0, done: 40 });
  expect(counted.columns.find((c) => c.key === 'dev')!.rest, 'what is counted but not on a card is said').toBe(4);
  expect(counted.alert.count).toBe(1);
  expect(counted.total).toBe(47);
});

test('PM3-R1 | cards keep the order of the list (the sort setting) inside their column', () => {
  const a = task('RUNNING'), b = task('READY'), c = task('LEASED'), d = task('RUNNING');
  expect(boardModel([a, b, c, d]).columns.find((x) => x.key === 'dev')!.cards.map((t) => t.id)).toEqual([a.id, c.id, d.id]);
});

test('PM3-R1 | the board on screen: six columns with name and number, a card says state, project, agent, priority, 等待回答', () => {
  const t = task('RUNNING', { title: '登入頁面', agent_unix_user: 'claude-ai01', agent_id: 'a', priority: 0, open_question_id: 'q1' });
  const html = board([t, task('READY')], { counts: { RUNNING: 1, READY: 7 } });
  expect(count(html, 'data-testid="board-column"')).toBe(6);
  expect([...html.matchAll(/data-stage="([a-z]+)"/g)].map((x) => x[1])).toEqual(['planning', 'queued', 'dev', 'check', 'merge', 'done']);
  for (const label of ['規劃', '待開始', '開發', '審查與驗證', '等待合併', '完成']) expect(html).toContain(`>${label}<`);
  expect(html).toMatch(/data-stage="queued" data-count="7"/);
  expect(count(html, 'data-testid="board-card"')).toBe(2);
  const card = html.slice(html.indexOf(`data-task-id="${t.id}"`));
  expect(card).toContain('登入頁面');
  expect(card).toContain(`href="/tasks/${t.id}"`);
  expect(card).toMatch(/class="pill st-RUNNING"[^>]*>執行中</);
  expect(card).toContain('Alpha');
  expect(card).toContain('claude-ai01');
  expect(card).toContain('P0');
  expect(card).toContain('等待回答');
});

test('PM3-R3 | 需處理 and 失敗 are an alert row above the columns, with their number; without them there is no row at all', () => {
  const m = boardModel([task('NEEDS_ATTENTION'), task('RUNNING'), task('FAILED'), task('NEEDS_ATTENTION')]);
  expect(m.alert.count).toBe(3);
  expect(m.alert.cards.map((t) => t.state)).toEqual(['NEEDS_ATTENTION', 'FAILED', 'NEEDS_ATTENTION']);
  expect(m.columns.flatMap((c) => c.cards).map((t) => t.state), 'not in any stage column').toEqual(['RUNNING']);
  const html = board([task('NEEDS_ATTENTION'), task('RUNNING'), task('FAILED'), task('NEEDS_ATTENTION')]);
  expect(html).toContain('data-testid="board-alert"');
  expect(html).toContain('3 個任務需要處理');
  expect(html).toMatch(/data-testid="board-alert-toggle"[^>]*aria-expanded="false"|aria-expanded="false"[^>]*data-testid="board-alert-toggle"/);
  expect(html.indexOf('data-testid="board-alert"'), 'above the columns').toBeLessThan(html.indexOf('data-testid="board-column"'));
  expect(count(html, 'data-testid="board-card"'), 'collapsed: only the stage card is drawn').toBe(1);
  const open = board([task('NEEDS_ATTENTION'), task('FAILED')], { alertOpen: true });
  expect(count(open, 'data-testid="board-card"'), 'expanded: the cards').toBe(2);
  const calm = board([task('RUNNING')]);
  expect(calm, 'no alert: no element, no space').not.toContain('board-alert');
  expect(boardModel([task('RUNNING')]).alert.count).toBe(0);
});

test('PM3-R4 | 取消中 and 已取消 are never on the board, nor asked for, nor counted', () => {
  const m = boardModel([task('CANCELED'), task('CANCEL_REQUESTED'), task('READY')], { CANCELED: 5, CANCEL_REQUESTED: 1, READY: 1 });
  expect([...m.columns.flatMap((c) => c.cards), ...m.alert.cards].map((t) => t.state)).toEqual(['READY']);
  expect(m.total).toBe(1);
  expect(board([task('CANCELED'), task('CANCEL_REQUESTED')]), 'no card').not.toContain('data-testid="board-card"');
  const q = boardQueries(DEFAULT_VIEW);
  for (const s of HIDDEN_STATES) expect(`${q.active}${q.done}`, s).not.toContain(s);
  expect(BOARD_ACTIVE_STATES.filter((s) => HIDDEN_STATES.includes(s) || s === 'DONE')).toEqual([]);
  expect([...BOARD_ACTIVE_STATES, 'DONE', ...HIDDEN_STATES].sort()).toEqual([...FLOW_ORDER].sort());
  // a filter on cancelled states only: the board asks for nothing
  expect(boardQueries(parseView('state=CANCELED&state=CANCEL_REQUESTED'))).toEqual({ active: null, done: null });
});

test('PM3-R5 | the board reads with the list\'s filters, search and sort: two requests, 完成 apart so it cannot crowd out the rest', () => {
  const q = boardQueries(DEFAULT_VIEW);
  expect(q.active).toBe(`/tasks?${BOARD_ACTIVE_STATES.map((s) => `state=${s}`).join('&')}&group_by=state&limit=200`);
  expect(q.done).toBe(`/tasks?state=DONE&limit=${BOARD_DONE_SHOWN}`);
  const v = parseView(`project_id=${P1}&priority=0&q=登入&sort=priority&group=agent&collapsed=x&layout=board&milestone_id=none`);
  const f = boardQueries(v);
  for (const part of [`project_id=${P1}`, 'priority=0', `q=${encodeURIComponent('登入')}`, 'milestone_id=none']) {
    expect(f.active, part).toContain(part);
    expect(f.done, part).toContain(part);
  }
  expect(f.active).toContain('sort=priority');
  // FIX-X1 (PM-RX1 #5): 完成 is always the 20 most recently updated; the sort setting orders those 20 on the page (boardData)
  expect(f.done, 'which 20 are 完成 does not depend on the sort').not.toContain('sort=');
  expect(f.active, 'the board is always by stage: the list\'s grouping is not sent').toContain('group_by=state');
  expect(f.active).not.toContain('group_by=agent');
  // a state filter narrows both requests
  expect(boardQueries(parseView('state=RUNNING&state=DONE'))).toEqual({ active: '/tasks?state=RUNNING&group_by=state&limit=200',
    done: `/tasks?state=DONE&limit=${BOARD_DONE_SHOWN}` });
  expect(boardQueries(parseView('state=RUNNING')).done, '完成 is filtered out').toBeNull();
  expect(boardQueries(parseView('state=DONE')).active).toBeNull();
  // switching the layout changes nothing else in the address, both ways
  const url = `layout=board&priority=0&project_id=${P1}&q=a&sort=priority&state=RUNNING`;
  expect(viewToSearch(parseView(url))).toBe(url);
  expect(viewToSearch({ ...parseView(url), layout: 'list' })).toBe(url.replace('layout=board&', ''));
  expect(tasksQuery({ ...parseView(url), layout: 'list' }, 50)).toBe(tasksQuery(parseView(url), 50));
});

test('PM3-R8 | 完成 shows 20 and a link to the whole list with the same filters; other columns show 50 and 「還有 N 個」', () => {
  expect([BOARD_DONE_SHOWN, BOARD_COLUMN_SHOWN]).toEqual([20, 50]);
  const v = parseView(`project_id=${P1}&q=a&layout=board&sort=priority`);
  const m = boardModel([...many('DONE', 25), ...many('READY', 60), ...many('RUNNING', 3)], { DONE: 131, READY: 60, RUNNING: 3 }, v);
  const col = (k: string) => m.columns.find((c) => c.key === k)!;
  expect(col('done').cards).toHaveLength(20);
  expect(col('done').count).toBe(131);
  expect(col('done').rest).toBe(111);
  expect(col('done').restHref, 'list layout, state=DONE, the filters and the sort kept').toBe(`/tasks?project_id=${P1}&q=a&sort=priority&state=DONE`);
  expect(col('queued').cards).toHaveLength(50);
  expect(col('queued').rest).toBe(10);
  expect(col('queued').restHref).toBe(`/tasks?project_id=${P1}&q=a&sort=priority&state=BLOCKED&state=READY`);
  expect(col('dev').rest, 'nothing more: no link').toBe(0);
  // 20 or fewer: all of them, nothing to link to
  expect(boardModel(many('DONE', 20), { DONE: 20 }).columns[5].rest).toBe(0);
  // a state filter stays inside the link (only the filtered states of that stage)
  const f = boardModel(many('RUNNING', 51), { RUNNING: 51 }, parseView('state=RUNNING&state=DONE&layout=board'));
  expect(f.columns.find((c) => c.key === 'dev')!.restHref).toBe('/tasks?state=RUNNING');

  const html = board([...many('DONE', 25), ...many('READY', 60)], { counts: { DONE: 131, READY: 60 }, view: v });
  expect(count(html, 'data-testid="board-card"')).toBe(70);
  const all = /<a[^>]*data-testid="board-done-all"[^>]*>([^<]*)</.exec(html);
  expect(all?.[1]).toBe('在清單檢視看全部');
  expect(all?.[0]).toContain(`href="/tasks?project_id=${P1}&amp;q=a&amp;sort=priority&amp;state=DONE"`);
  const more = /<a[^>]*data-testid="board-more"[^>]*>([^<]*)</.exec(html);
  expect(more?.[1]).toBe('還有 10 個');
  expect(count(board(many('DONE', 20), { counts: { DONE: 20 } }), 'board-done-all')).toBe(0);
});

test('PM3-R7 R9 | a card cannot be dragged and is one Tab stop; nothing on the board offers dragging', () => {
  const html = board([task('RUNNING'), task('NEEDS_ATTENTION')], { alertOpen: true });
  const cards = [...html.matchAll(/<article[^>]*data-testid="board-card"[^>]*>/g)].map((m) => m[0]);
  expect(cards).toHaveLength(2);
  for (const c of cards) {
    expect(c).toContain('draggable="false"');
    expect(c).toContain('tabindex="0"');
  }
  expect(html).not.toContain('draggable="true"');
  for (const a of [...html.matchAll(/<a [^>]*>/g)].map((m) => m[0])) expect(a, 'a link is draggable by default').toContain('draggable="false"');
  const css = fs.readFileSync(path.join(ROOT, 'web/src/pm-board.css'), 'utf8');
  expect(css, 'the pointer never looks like dragging').not.toMatch(/cursor:\s*(grab|grabbing|move)/);
});

test('PM3-R10 | six equal columns that fit the width: the grid never asks for more than its container', () => {
  const css = fs.readFileSync(path.join(ROOT, 'web/src/pm-board.css'), 'utf8');
  expect(css).toMatch(/grid-template-columns:\s*repeat\(6,\s*minmax\(0,\s*1fr\)\)/);
});

test('PM3-R6 | a control can be switched off with the reason on it: the 分組 select in board layout', () => {
  const html = renderToStaticMarkup(createElement(SelectField, { label: '分組', testid: 'tasks-group', value: 'stage', disabled: true,
    hint: '看板固定依階段分欄，切回清單才能改分組', options: [{ value: 'stage', label: '階段' }], onChange: noop }));
  expect(html).toMatch(/<select[^>]*disabled=""/);
  expect(html).toContain('title="看板固定依階段分欄，切回清單才能改分組"');
  expect(html, 'the reason is also there for a screen reader').toMatch(/aria-describedby="[^"]+"/);
  expect(html).toContain('階段');
  const on = renderToStaticMarkup(createElement(SelectField, { label: '分組', value: 'a', options: [{ value: 'a', label: 'A' }], onChange: noop }));
  expect(on).not.toContain('disabled');
  const menu = renderToStaticMarkup(createElement(Menu, { label: '欄位', title: '要顯示的欄位', testid: 'tasks-columns', disabled: true,
    hint: '看板的卡片內容是固定的', children: () => null }));
  expect(menu).toMatch(/<button[^>]*disabled=""/);
  expect(menu).toContain('看板的卡片內容是固定的');
});

// ---------------------------------------------------------------- FIX-X1 (docs/dev/tickets/pm/FIX-X1.md)

const page = (items: TaskItem[], counts: Record<string, number>): TaskPage => ({ items, next_cursor: null,
  total: Object.values(counts).reduce((n, c) => n + c, 0), groups: Object.entries(counts).map(([key, count]) => ({ key, label: key, count })) });
const NO_DONE: TaskPage = { items: [], next_cursor: null, total: 0 };
const DEV = ['LEASED', 'RUNNING', 'RECOVERY_PENDING'];
const at = (minutes: number) => new Date(Date.UTC(2026, 11, 24, 0, minutes)).toISOString();

test('FIX-X1 PM-RX1 #1 PM3-R1 R3 | the newest 200 are all drafts: the one older running task and the one alert are still read and drawn', () => {
  const drafts = many('DRAFT', 200);
  const running = task('RUNNING'), attention = task('NEEDS_ATTENTION');
  const active = page(drafts, { DRAFT: 200, RUNNING: 1, NEEDS_ATTENTION: 1 }); // the two are past the 200 rows of the first request
  const ups = boardTopUps(DEFAULT_VIEW, active);
  expect(ups, 'only the parts that did not get min(count, 50) cards are asked for again').toEqual([
    { states: DEV, query: `/tasks?${DEV.map((s) => `state=${s}`).join('&')}&limit=${BOARD_COLUMN_SHOWN}` },
    { states: ALERT_STATES, query: `/tasks?${ALERT_STATES.map((s) => `state=${s}`).join('&')}&limit=${BOARD_COLUMN_SHOWN}` },
  ]);
  const data = boardData(DEFAULT_VIEW, active, NO_DONE, [{ states: DEV, items: [running] }, { states: ALERT_STATES, items: [attention] }]);
  const m = boardModel(data.items, data.counts, DEFAULT_VIEW);
  const dev = m.columns.find((c) => c.key === 'dev')!;
  expect(dev.cards.map((t) => t.id), 'the task itself, not 「還有 1 個」').toEqual([running.id]);
  expect([dev.count, dev.rest]).toEqual([1, 0]);
  expect(m.alert.cards.map((t) => t.id)).toEqual([attention.id]);
  expect([m.alert.count, m.alert.rest]).toEqual([1, 0]);
  const planning = m.columns.find((c) => c.key === 'planning')!;
  expect([planning.cards.length, planning.count, planning.rest]).toEqual([50, 200, 150]);
  expect(data.total).toBe(202);
  // without the second read the bug is back: counted, but no card
  const bare = boardData(DEFAULT_VIEW, active, NO_DONE);
  expect(boardModel(bare.items, bare.counts, DEFAULT_VIEW).columns.find((c) => c.key === 'dev')!.rest).toBe(1);
});

test('FIX-X1 PM-RX1 #1 | the extra reads keep the filters, the search, the sort and the state filter; none when the first read has enough', () => {
  const v = parseView(`project_id=${P1}&q=a&sort=priority&state=DRAFT&state=RUNNING&state=FAILED&layout=board`);
  const ups = boardTopUps(v, page(many('DRAFT', 200), { DRAFT: 300, RUNNING: 2, FAILED: 1 }));
  expect(ups).toEqual([
    { states: ['RUNNING'], query: `/tasks?project_id=${P1}&state=RUNNING&q=a&sort=priority&limit=50` },
    { states: ['FAILED'], query: `/tasks?project_id=${P1}&state=FAILED&q=a&sort=priority&limit=50` },
  ]);
  // everything fits in the first read: nothing more is asked
  expect(boardTopUps(DEFAULT_VIEW, page([...many('DRAFT', 60), task('RUNNING'), task('FAILED')], { DRAFT: 60, RUNNING: 1, FAILED: 1 }))).toEqual([]);
  // a column with more than 50 that already has its 50 is complete
  expect(boardTopUps(DEFAULT_VIEW, page(many('READY', 200), { READY: 500 }))).toEqual([]);
  // sorted by state the 200 can end inside a column: 30 of 60 → the column is read again and gets its 50, in the order of that read
  const planning = many('DRAFT', 30), again = many('DRAFT', 50);
  const cut = page([...many('READY', 170), ...planning], { READY: 170, DRAFT: 60 });
  expect(boardTopUps(DEFAULT_VIEW, cut).map((u) => u.states)).toEqual([['DRAFT', 'WAIT_APPROVAL', 'HOLD']]);
  const data = boardData(DEFAULT_VIEW, cut, NO_DONE, [{ states: ['DRAFT', 'WAIT_APPROVAL', 'HOLD'], items: again }]);
  const col = boardModel(data.items, data.counts).columns[0];
  expect(col.cards.map((t) => t.id), 'the second read replaces the partial cards of that column').toEqual(again.map((t) => t.id));
  expect(col.rest).toBe(10);
  expect(data.items.filter((t) => t.state === 'READY')).toHaveLength(170);
});

test('FIX-X1 PM-RX1 #5 PM3-R8 | 完成 is the 20 most recently updated, whatever the sort; the sort orders those 20', () => {
  for (const sort of ['updated_at', '-updated_at', 'priority', '-created_at', 'state']) {
    expect(boardQueries(parseView(`sort=${sort}`)).done, sort).toBe(`/tasks?state=DONE&limit=${BOARD_DONE_SHOWN}`);
  }
  // 21 finished tasks; the server answers the default order (newest update first), so the oldest one is not among the 20
  const newest20 = Array.from({ length: 20 }, (_, i) => task('DONE', { updated_at: at(100 - i), created_at: at(i), priority: i % 3 }));
  const done: TaskPage = { items: newest20, next_cursor: 'p20', total: 21 };
  const col = (sort: string) => {
    const v = parseView(`sort=${sort}&layout=board`);
    const d = boardData(v, page([], {}), done);
    return boardModel(d.items, d.counts, v).columns[5];
  };
  expect(col('updated_at').cards.map((t) => t.id)).toEqual(newest20.map((t) => t.id));
  const reversed = col('-updated_at');
  expect(reversed.cards.map((t) => t.id), 'oldest update first — of the newest 20').toEqual([...newest20].reverse().map((t) => t.id));
  expect(reversed.cards.map((t) => t.id), 'the most recently finished task is still there').toContain(newest20[0].id);
  expect([reversed.count, reversed.rest]).toEqual([21, 1]);
  expect(reversed.restHref, 'the link to the whole list keeps the sort').toBe('/tasks?sort=-updated_at&state=DONE');
  expect(col('created_at').cards.map((t) => t.id)).toEqual(newest20.map((t) => t.id));
  expect(col('-created_at').cards.map((t) => t.id)).toEqual([...newest20].reverse().map((t) => t.id));
  const byPriority = col('priority').cards;
  expect(byPriority.map((t) => t.priority)).toEqual([...newest20.map((t) => t.priority)].sort((a, b) => a - b));
  expect(byPriority.filter((t) => t.priority === 0).map((t) => t.id), 'equal values: by id, as the server does')
    .toEqual(newest20.filter((t) => t.priority === 0).map((t) => t.id).sort());
});

test('FIX-X1 PM-RX1 #5 | sortTasks orders like PM-1: the key, then the id; 「最近更新」 is newest first and `-` reverses', () => {
  const a = task('RUNNING', { id: 'a', updated_at: at(1), created_at: at(9), priority: 2 });
  const b = task('DRAFT', { id: 'b', updated_at: at(3), created_at: at(8), priority: 0 });
  const c = task('DONE', { id: 'c', updated_at: at(2), created_at: at(7), priority: 2 });
  const ids = (sort: string) => sortTasks([a, b, c], parseView(`sort=${sort}`).sort).map((t) => t.id);
  expect(ids('updated_at')).toEqual(['b', 'c', 'a']);
  expect(ids('-updated_at')).toEqual(['a', 'c', 'b']);
  expect(ids('created_at')).toEqual(['c', 'b', 'a']);
  expect(ids('-created_at')).toEqual(['a', 'b', 'c']);
  expect(ids('priority')).toEqual(['b', 'a', 'c']);
  expect(ids('-priority'), 'the id stays ascending inside equal values').toEqual(['a', 'c', 'b']);
  expect(ids('state'), 'flow order').toEqual(['b', 'a', 'c']);
  expect(ids('-state')).toEqual(['c', 'a', 'b']);
  const input = [a, b, c];
  sortTasks(input, 'priority');
  expect(input.map((t) => t.id), 'a new list: the input is not reordered').toEqual(['a', 'b', 'c']);
});

test('FIX-X1 PM-RX1 #7 | a task read as 等待合併 by one request and as 完成 by the other is one card, counted once', () => {
  const before = task('MERGE_PENDING', { id: 'x', updated_at: at(1) });
  const after = { ...before, state: 'DONE', updated_at: at(2) };
  const other = task('RUNNING');
  const data = boardData(DEFAULT_VIEW, page([other, before], { RUNNING: 1, MERGE_PENDING: 1 }), { items: [after], next_cursor: null, total: 1 });
  expect(data.items.map((t) => [t.id, t.state]), 'the newer reading wins').toEqual([[other.id, 'RUNNING'], ['x', 'DONE']]);
  expect(data.counts).toMatchObject({ RUNNING: 1, MERGE_PENDING: 0, DONE: 1 });
  expect(data.total).toBe(2);
  const m = boardModel(data.items, data.counts);
  expect(m.columns.map((c) => c.count)).toEqual([0, 0, 1, 0, 0, 1]);
  expect(m.total).toBe(2);
  // also between the first read and an extra read of another part
  const moved = boardData(DEFAULT_VIEW, page([{ ...before, state: 'RUNNING' }], { RUNNING: 1, NEEDS_ATTENTION: 1 }), NO_DONE,
    [{ states: ALERT_STATES, items: [{ ...before, state: 'NEEDS_ATTENTION', updated_at: at(5) }] }]);
  expect(moved.items.map((t) => [t.id, t.state])).toEqual([['x', 'NEEDS_ATTENTION']]);
  expect(moved.counts).toMatchObject({ RUNNING: 0, NEEDS_ATTENTION: 1 });
  expect(moved.total).toBe(1);
});

test('FIX-X1 PM2-R11 | the list scrolls sideways inside its card: nothing positioned inside it can widen the page', () => {
  // the 預覽 column header is text for a screen reader only (.pm-sr, position: absolute). Without a positioned ancestor its
  // containing block is the page, so at the far end of a wide table it sat outside the viewport and made the page scroll
  // (1024px, every column on: 263px) although .tasks-main (min-width: 0) and .pm-list (overflow-x: auto) held the table.
  const css = fs.readFileSync(path.join(ROOT, 'web/src/pm-tasks.css'), 'utf8');
  const rule = /\.pm-list\s*\{([^}]*)\}/.exec(css);
  expect(rule, '.pm-list rule').not.toBeNull();
  expect(rule![1]).toMatch(/overflow-x:\s*auto/);
  expect(rule![1], 'the scroll container is the containing block of what is inside it').toMatch(/position:\s*relative/);
  expect(css).toMatch(/\.tasks-main\s*\{[^}]*min-width:\s*0/);
});

// ---------------------------------------------------------------- PM-7 R12 (the task list)

test('PM7-R12 | 里程碑 is a grouping and an optional column of the list (not shown by default)', () => {
  expect(GROUP_CHOICES).toEqual(['none', 'state', 'project', 'agent', 'priority', 'milestone']);
  expect(COLUMNS).toContain('milestone');
  expect(DEFAULT_COLUMNS, 'the default four are unchanged').toEqual(['project', 'agent', 'priority', 'updated_at']);
  expect(parseColumns('["milestone","project"]')).toEqual(['project', 'milestone']);
  expect(parseView(`milestone_id=${M1}&milestone_id=none&group=milestone`)).toMatchObject({ milestone_id: [M1, 'none'], group: 'milestone' });
  expect(tasksQuery(parseView(`milestone_id=${M1}&milestone_id=none&group=milestone`), 50))
    .toBe(`/tasks?milestone_id=${M1}&milestone_id=none&group_by=milestone&limit=50`);
});

test('PM7-R12 | the 里程碑 choices come from the tasks the user may see: by name, 「沒有里程碑」 always there and last', () => {
  const groups = [{ key: 'none', label: '沒有里程碑', count: 4 }, { key: M2, label: 'v2', count: 1 }, { key: M1, label: 'v1', count: 2 }];
  expect(milestoneOptions(groups)).toEqual([{ value: M1, label: 'v1' }, { value: M2, label: 'v2' }, { value: 'none', label: '沒有里程碑' }]);
  expect(milestoneOptions(undefined)).toEqual([{ value: 'none', label: '沒有里程碑' }]);
  expect(milestoneOptions([{ key: M1, label: 'v1', count: 1 }]).map((o) => o.value), 'every task has one: 「沒有里程碑」 can still be picked')
    .toEqual([M1, 'none']);
  // two projects may both have a "v1": the two choices must not read the same
  const twins = milestoneOptions([{ key: M1, label: 'v1', count: 1 }, { key: M2, label: 'v1', count: 1 }]);
  expect(twins.map((o) => o.label)).toEqual([`v1（${M1.slice(0, 8)}）`, `v1（${M2.slice(0, 8)}）`, '沒有里程碑']);
});
