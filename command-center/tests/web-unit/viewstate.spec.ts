// PM-2 (ADR-0028 §3): the task page's state lives in the query string. These are the pure functions behind it
// (web/src/viewstate.ts), with the relative-time helper every PM list shares (`ago`, handed to pages by web/src/controls.tsx).
import { expect, test } from '@playwright/test';
import { mergeSearch } from '../../web/src/route';
import { FLOW_ORDER } from '../../web/src/stages';
import { ago, awaitsView, CLEAR_FILTERS, columnsKey, DEFAULT_COLUMNS, DEFAULT_VIEW, footMode, groupKey, hasFilters, listPhase, milestoneNames,
  orderGroups, parseColumns, parseView, peekAfterFocus, peekAfterToggle, peekSurvives, projectOptions, sectionsOf, serializeColumns, tasksQuery,
  toggleValue, viewParams, viewToSearch, VIEW_WAIT_MS, type TaskItem } from '../../web/src/viewstate';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const A1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const task = (over: Partial<TaskItem>): TaskItem => ({ id: P1, project_id: P1, title: 't', state: 'READY', priority: 2, project_name: 'Alpha',
  agent_id: null, agent_unix_user: null, milestone_id: null, ...over } as TaskItem);

test('PM2-R14 | an empty address is the default view: no filter, grouped by state, newest update first, list', () => {
  expect(parseView('')).toEqual(DEFAULT_VIEW);
  expect(DEFAULT_VIEW).toMatchObject({ project_id: [], state: [], priority: [], agent_id: [], milestone_id: [], q: '', sort: 'updated_at',
    group: 'state', layout: 'list', collapsed: [] });
  expect(viewToSearch(DEFAULT_VIEW), 'defaults are not written to the address').toBe('');
  expect(parseView('?'), 'a leading ? is accepted').toEqual(DEFAULT_VIEW);
});

test('PM2-R14 | address → state → address is unchanged', () => {
  const urls = [
    '',
    'state=RUNNING',
    'state=RUNNING&state=READY',
    `project_id=${P1}&state=BLOCKED`,
    `agent_id=${A1}&agent_id=none&priority=0&priority=3`,
    'milestone_id=none&q=%E7%99%BB%E5%85%A5',
    'group=agent&sort=priority',
    'group=none&sort=-created_at',
    'collapsed=RUNNING&collapsed=DONE&state=RUNNING',
    `collapsed=${P2}&group=project&layout=board&q=a+b`,
  ];
  for (const url of urls) expect(viewToSearch(parseView(url)), url).toBe(url);
  expect(viewToSearch(parseView(`?state=READY&project_id=${P1}`)), 'keys come out in one stable order').toBe(`project_id=${P1}&state=READY`);
});

test('PM2-R14 | state → address → state is unchanged', () => {
  const v = { ...DEFAULT_VIEW, project_id: [P1, P2], state: ['RUNNING', 'READY'], priority: ['0'], agent_id: ['none', A1], q: '登入 頁',
    sort: '-priority' as const, group: 'project' as const, collapsed: [P2] };
  expect(parseView(viewToSearch(v))).toEqual(v);
});

test('PM2-R14 | unknown or invalid parameters are ignored without an error', () => {
  expect(parseView('state=NOPE&state=RUNNING&state=running').state, 'unknown state').toEqual(['RUNNING']);
  expect(parseView('priority=9&priority=-1&priority=x&priority=1.5&priority=4').priority, 'priority outside 0–4').toEqual(['4']);
  expect(parseView(`project_id=abc&project_id=${P1}&project_id=none`).project_id, 'project ids are uuids').toEqual([P1]);
  expect(parseView(`agent_id=abc&agent_id=${A1}&agent_id=none`).agent_id, 'agent ids are uuids or none').toEqual([A1, 'none']);
  expect(parseView(`milestone_id=1&milestone_id=none`).milestone_id).toEqual(['none']);
  expect(parseView('sort=title').sort, 'unknown sort').toBe('updated_at');
  expect(parseView('sort=--state').sort).toBe('updated_at');
  expect(parseView('group=owner').group, 'unknown group').toBe('state');
  expect(parseView('layout=calendar').layout, 'unknown layout').toBe('list');
  expect(parseView(`q=${'x'.repeat(101)}`).q, 'q longer than 100 characters').toBe('');
  expect(parseView(`q=${'x'.repeat(100)}`).q).toBe('x'.repeat(100));
  expect(parseView('q=%20%20').q, 'blank q').toBe('');
  expect(parseView('state=RUNNING&state=RUNNING').state, 'repeated values count once').toEqual(['RUNNING']);
  expect(parseView('collapsed=RUNNING&group=none').collapsed, 'nothing to collapse without groups').toEqual([]);
  expect(parseView(`collapsed=${'x'.repeat(65)}&collapsed=&collapsed=DONE`).collapsed).toEqual(['DONE']);
  expect(parseView('foo=bar&utm_source=x&%E0%A4%A=1&state'), 'unknown keys and broken encoding').toEqual(DEFAULT_VIEW);
  expect(viewToSearch(parseView('foo=bar&state=NOPE&sort=title&priority=9')), 'nothing invalid survives the round trip').toBe('');
});

test('PM2-R2 | viewParams is a patch for the address: defaults and empty values remove their key, other keys stay', () => {
  const v = parseView('state=RUNNING&group=agent');
  expect(mergeSearch('other=1&q=old&sort=priority', viewParams(v))).toBe('group=agent&other=1&state=RUNNING');
  expect(mergeSearch(`state=RUNNING&project_id=${P1}&q=x&group=agent&milestone_id=none`, CLEAR_FILTERS), '清除全部 keeps grouping and sorting')
    .toBe('group=agent');
});

test('PM2-R3 | toggleValue adds a missing value and removes a present one (several values of one field are OR)', () => {
  expect(toggleValue([], 'RUNNING')).toEqual(['RUNNING']);
  expect(toggleValue(['RUNNING'], 'READY')).toEqual(['RUNNING', 'READY']);
  expect(toggleValue(['RUNNING', 'READY'], 'RUNNING')).toEqual(['READY']);
});

test('PM2-R8 | hasFilters: a filter or a search counts, grouping and sorting do not', () => {
  expect(hasFilters(DEFAULT_VIEW)).toBe(false);
  expect(hasFilters(parseView('group=agent&sort=state&collapsed=x'))).toBe(false);
  expect(hasFilters(parseView('state=DONE'))).toBe(true);
  expect(hasFilters(parseView('q=a'))).toBe(true);
  expect(hasFilters(parseView('milestone_id=none'))).toBe(true);
});

test('PM2-R1 R3 R7 | tasksQuery builds the PM-1 request: repeated keys, group_by, the number of rows already loaded as limit', () => {
  expect(tasksQuery(DEFAULT_VIEW, 50)).toBe('/tasks?group_by=state&limit=50');
  expect(tasksQuery(parseView(`state=RUNNING&state=READY&project_id=${P1}&q=登入&group=none&sort=priority&collapsed=x&layout=board`), 150))
    .toBe(`/tasks?project_id=${P1}&state=RUNNING&state=READY&q=${encodeURIComponent('登入')}&sort=priority&limit=150`);
  expect(tasksQuery(parseView(`agent_id=none&priority=1&milestone_id=none&group=agent&sort=-created_at`), 200))
    .toBe('/tasks?priority=1&agent_id=none&milestone_id=none&sort=-created_at&group_by=agent&limit=200');
  expect(tasksQuery(DEFAULT_VIEW, 0), 'limit is kept inside 1–200').toBe('/tasks?group_by=state&limit=1');
  expect(tasksQuery(DEFAULT_VIEW, 999)).toBe('/tasks?group_by=state&limit=200');
});

test('PM2-R4 | groupKey: one key per task; no agent and no milestone are "none"', () => {
  const t = task({ state: 'RUNNING', project_id: P2, priority: 3, agent_id: A1, milestone_id: null });
  expect(groupKey('state', t)).toBe('RUNNING');
  expect(groupKey('project', t)).toBe(P2);
  expect(groupKey('priority', t)).toBe('3');
  expect(groupKey('agent', t)).toBe(A1);
  expect(groupKey('agent', task({ agent_id: null }))).toBe('none');
  expect(groupKey('milestone', t)).toBe('none');
});

test('PM2-R1 R4 | orderGroups: states in flow order, priority high to low, projects and agents by name, 未指定 last', () => {
  const g = (key: string, label = key, count = 1) => ({ key, label, count });
  expect(orderGroups('state', [g('DONE'), g('RUNNING'), g('DRAFT'), g('FAILED'), g('READY')]).map((x) => x.key))
    .toEqual(['DRAFT', 'READY', 'RUNNING', 'DONE', 'FAILED']);
  expect(orderGroups('state', FLOW_ORDER.map((s) => g(s)).reverse()).map((x) => x.key), 'every state has a place').toEqual([...FLOW_ORDER]);
  expect(orderGroups('state', [g('RUNNING', 'whatever')], { RUNNING: '執行中' })[0].label, 'state labels are the page\'s shared zh-TW ones')
    .toBe('執行中');
  expect(orderGroups('state', [g('RUNNING', '執行中'), g('NEW_STATE', '')]).map((x) => x.label), 'else the server label, else the key')
    .toEqual(['執行中', 'NEW_STATE']);
  expect(orderGroups('priority', [g('3'), g('0'), g('4'), g('1')]).map((x) => x.label)).toEqual(['P0', 'P1', 'P3', 'P4']);
  expect(orderGroups('project', [g(P2, 'beta'), g(P1, 'Alpha'), g('x', 'gamma')]).map((x) => x.label)).toEqual(['Alpha', 'beta', 'gamma']);
  expect(orderGroups('agent', [g('none', '未指定', 5), g(A1, 'codex-ai01'), g(P1, 'claude-ai01')]).map((x) => x.label))
    .toEqual(['claude-ai01', 'codex-ai01', '未指定']);
  expect(orderGroups('milestone', [g('none', '沒有里程碑'), g(P1, 'M2'), g(P2, 'M1')]).map((x) => x.label)).toEqual(['M1', 'M2', '沒有里程碑']);
  expect(orderGroups('agent', [g('none', '')])[0].label, 'an empty label still reads as text').toBe('未指定');
  const input = [g('DONE'), g('DRAFT')];
  orderGroups('state', input);
  expect(input.map((x) => x.key), 'the input is not reordered').toEqual(['DONE', 'DRAFT']);
});

test('PM2-R1 | sectionsOf: the header number is the count of the whole result, rows keep the order of the list', () => {
  const items = [task({ id: 'a', state: 'RUNNING' }), task({ id: 'b', state: 'DRAFT' }), task({ id: 'c', state: 'RUNNING' })];
  const s = sectionsOf('state', items, [{ key: 'RUNNING', label: '執行中', count: 4 }, { key: 'DRAFT', label: '草稿', count: 1 },
    { key: 'DONE', label: '完成', count: 7 }]);
  expect(s.map((x) => [x.key, x.label, x.count, x.rows.map((r) => r.id)])).toEqual([
    ['DRAFT', '草稿', 1, ['b']], ['RUNNING', '執行中', 4, ['a', 'c']], ['DONE', '完成', 7, []]]);
});

test('PM2-R1 | sectionsOf: without grouping there is one section; a row whose group the server did not count is still shown', () => {
  const items = [task({ id: 'a', agent_id: A1, agent_unix_user: 'claude-ai01' }), task({ id: 'b' })];
  expect(sectionsOf('none', items, undefined, 9)).toEqual([{ key: '', label: '', count: 9, rows: items }]);
  const s = sectionsOf('agent', items, []);
  expect(s.map((x) => [x.key, x.label, x.count, x.rows.length])).toEqual([[A1, 'claude-ai01', 1, 1], ['none', '未指定', 1, 1]]);
  const p = sectionsOf('project', [task({ id: 'a', project_id: P2, project_name: 'Beta' })], undefined);
  expect(p.map((x) => [x.key, x.label, x.count])).toEqual([[P2, 'Beta', 1]]);
});

test('PM2-R6 | columns: the stored choice is read back; unknown names are dropped; a broken value falls back to the default four', () => {
  expect(DEFAULT_COLUMNS).toEqual(['project', 'agent', 'priority', 'updated_at']);
  expect(parseColumns(null)).toEqual(DEFAULT_COLUMNS);
  expect(parseColumns('not json')).toEqual(DEFAULT_COLUMNS);
  expect(parseColumns('{"a":1}')).toEqual(DEFAULT_COLUMNS);
  expect(parseColumns('[]'), 'every optional column can be off').toEqual([]);
  expect(parseColumns('["wait_reason","project","state","title","nope",3,"project"]'), 'kept in the fixed column order')
    .toEqual(['project', 'wait_reason']);
  expect(parseColumns(serializeColumns(['capability', 'created_at', 'agent']))).toEqual(['agent', 'created_at', 'capability']);
});

test('PM-CONTRACT §3.3 | ago: 剛剛, minutes, hours, 昨天, days, then the date after a week', () => {
  const now = Date.parse('2026-12-24T12:00:00Z');
  const at = (ms: number) => new Date(now - ms).toISOString();
  const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
  expect(ago(null, now)).toBe('—');
  expect(ago('not a date', now)).toBe('—');
  expect(ago(at(0), now)).toBe('剛剛');
  expect(ago(at(59_000), now)).toBe('剛剛');
  expect(ago(at(-5 * MIN), now), 'a clock slightly ahead is not "in the future"').toBe('剛剛');
  expect(ago(at(MIN), now)).toBe('1 分鐘前');
  expect(ago(at(3 * MIN + 20_000), now)).toBe('3 分鐘前');
  expect(ago(at(59 * MIN), now)).toBe('59 分鐘前');
  expect(ago(at(2 * HOUR + 5 * MIN), now)).toBe('2 小時前');
  expect(ago(at(23 * HOUR), now)).toBe('23 小時前');
  expect(ago(at(DAY), now)).toBe('昨天');
  expect(ago(at(47 * HOUR), now)).toBe('昨天');
  expect(ago(at(3 * DAY), now)).toBe('3 天前');
  expect(ago(at(7 * DAY), now)).toBe('7 天前');
  expect(ago(at(8 * DAY), now)).toBe(new Date(now - 8 * DAY).toLocaleDateString('zh-TW'));
});

// ------------------------------------------------------------------ FIX-W5 (review PM-R5)

test('PM2-R1 | FIX-W5 #1: 最近更新 is the API default (newest first, no sort sent); its reverse asks for the ascending order', () => {
  expect(tasksQuery(DEFAULT_VIEW, 50), 'the default is left to the API: -updated_at since FIX-W1').toBe('/tasks?group_by=state&limit=50');
  expect(tasksQuery(parseView('sort=updated_at'), 50)).toBe('/tasks?group_by=state&limit=50');
  expect(tasksQuery(parseView('sort=-updated_at&group=none'), 50), '（反向）of newest-first is oldest-first, not the same list again')
    .toBe('/tasks?sort=updated_at&limit=50');
  expect(tasksQuery(parseView('sort=-priority&group=none'), 50), 'the other keys go out as they are').toBe('/tasks?sort=-priority&limit=50');
  expect(tasksQuery(parseView('sort=created_at&group=none'), 50)).toBe('/tasks?sort=created_at&limit=50');
  expect(viewToSearch(parseView('sort=-updated_at')), 'the address keeps the choice').toBe('sort=-updated_at');
});

test('PM2-R2 R9 | FIX-W5 #2: a result is shown only under the conditions it was read with', () => {
  const A = 'state=DRAFT', B = 'state=RUNNING';
  expect(listPhase({ shown: null, wanted: A, failed: false })).toBe('loading');
  expect(listPhase({ shown: null, wanted: A, failed: true }), 'first load failed: error and 重試').toBe('error');
  expect(listPhase({ shown: A, wanted: A, failed: false })).toBe('ready');
  expect(listPhase({ shown: A, wanted: A, failed: true }), 'same conditions, a refresh failed: keep the list (shared warning)').toBe('ready');
  expect(listPhase({ shown: A, wanted: B, failed: true }), 'the new conditions failed: the old rows are not theirs').toBe('error');
  expect(listPhase({ shown: A, wanted: B, failed: false, total: 12 }), 'still on its way: old rows, marked as loading').toBe('switching');
  expect(listPhase({ shown: A, wanted: B, failed: false, total: 0 }), 'an old empty result says nothing about the new conditions').toBe('loading');
});

test('PM2-R7 | FIX-W5 #2: the 200-row hint depends on what was loaded, not on what was asked for', () => {
  expect(footMode(50, 205, 50)).toBe('more');
  expect(footMode(150, 205, 150), '150 → 200 failed: 150 rows are on screen, 載入更多 stays').toBe('more');
  expect(footMode(200, 205, 200)).toBe('narrow');
  expect(footMode(40, 40, 50)).toBe('done');
  expect(footMode(200, 200, 200)).toBe('done');
  expect(footMode(199, 205, 200), 'a row left the result between two reads: still at the cap').toBe('narrow');
});

test('PM2-R6 | FIX-W5 #6: the column choice is stored per signed-in user', () => {
  expect(columnsKey('alice')).toBe('cc.pm.tasks.columns:alice');
  expect(columnsKey('alice')).not.toBe(columnsKey('bob'));
  expect(columnsKey(null), 'who is signed in is not known yet: nothing is read or written').toBeNull();
  expect(columnsKey(''), 'no shared key for a nameless user').toBeNull();
});

test('PM2-R14 | FIX-W5 #7: a search with a NUL character is dropped, the rest of the address stays', () => {
  const v = parseView('state=READY&q=%00');
  expect(v.q).toBe('');
  expect(v.state).toEqual(['READY']);
  expect(parseView('q=a%00b').q).toBe('');
  expect(tasksQuery(v, 50)).toBe('/tasks?state=READY&group_by=state&limit=50');
  expect(viewToSearch(v)).toBe('state=READY');
  expect(tasksQuery({ ...DEFAULT_VIEW, q: 'a\u0000b' }, 50), 'never sent, whatever built the state').toBe('/tasks?group_by=state&limit=50');
});

test('PM2-R2 | FIX-W5 #8: project choices are /projects plus every project that has tasks (the 201st too), by name', () => {
  const listed = Array.from({ length: 200 }, (_, i) => ({ id: `p${i}`, name: `專案 ${String(i).padStart(3, '0')}` }));
  const groups = [{ key: 'p5', label: '專案 005', count: 3 }, { key: 'old', label: '專案 000 之前', count: 2 }];
  const options = projectOptions(listed, groups);
  expect(options).toHaveLength(201);
  expect(options.map((o) => o.value).slice(0, 3), 'the oldest project, missing from the newest 200, in its place by name').toEqual(['p0', 'old', 'p1']);
  expect(options[1]).toEqual({ value: 'old', label: '專案 000 之前' });
  expect(options.filter((o) => o.value === 'p5'), 'no project twice').toEqual([{ value: 'p5', label: '專案 005' }]);
  expect(projectOptions(listed, undefined)).toHaveLength(200);
  expect(projectOptions([{ id: 'b', name: 'beta' }, { id: 'a', name: 'Alpha' }], []).map((o) => o.label)).toEqual(['Alpha', 'beta']);
});

test('PM-CONTRACT §4.1 | the `view` key of a saved view is kept in the address and ignored by the page state', () => {
  const url = 'layout=board&state=RUNNING&view=builtin-active';
  expect(parseView(url), 'not part of the state').toEqual({ ...DEFAULT_VIEW, state: ['RUNNING'], layout: 'board' });
  // a change of the page writes only its own keys: the mark of the view stays for views.tsx to compare
  expect(mergeSearch(url, { layout: viewParams({ ...parseView(url), layout: 'list' }).layout })).toBe('state=RUNNING&view=builtin-active');
  expect(mergeSearch(url, CLEAR_FILTERS), '清除全部 leaves it too').toBe('layout=board&view=builtin-active');
});

// ---------------------------------------------------------------- FIX-X1 (docs/dev/tickets/pm/FIX-X1.md)

test('FIX-X1 PM-RX1 #3 | a short link (only `view=`) is not queried until views.tsx has completed the address', () => {
  expect(awaitsView('view=builtin-done'), 'a pasted short link: the conditions are not in the address yet').toBe(true);
  expect(awaitsView('?view=11111111-1111-4111-8111-111111111111')).toBe(true);
  expect(awaitsView('view=builtin-done&utm=x'), 'a key the page does not know is not a condition').toBe(true);
  expect(awaitsView('state=DONE&view=builtin-done'), 'completed: this is the screen').toBe(false);
  // every key of the page counts, also one that spells a default out (views.tsx keeps e.g. layout=list on a view that was emptied)
  for (const k of ['project_id', 'state', 'priority', 'agent_id', 'milestone_id', 'q', 'sort', 'group', 'layout', 'collapsed']) {
    expect(awaitsView(`view=builtin-done&${k}=x`), k).toBe(false);
  }
  expect(awaitsView('view=builtin-done&layout=list')).toBe(false);
  expect(awaitsView(''), 'no view: nothing to wait for').toBe(false);
  expect(awaitsView('view='), 'an empty view is no view').toBe(false);
  expect(awaitsView('state=DONE')).toBe(false);
  expect(VIEW_WAIT_MS, 'the wait is bounded: a view that stores no condition never changes the address').toBeLessThanOrEqual(2000);
  expect(VIEW_WAIT_MS).toBeGreaterThan(0);
});

test('FIX-X1 PM-RX1 #2, PM-RX4 #1 | Space toggles the preview; while it is open it follows the focused task', () => {
  expect(peekAfterToggle(null, 'a'), 'Space on a row opens it').toBe('a');
  expect(peekAfterToggle('a', 'a'), 'the same task again closes it').toBeNull();
  expect(peekAfterToggle('a', 'b'), '預覽 on another row shows that one').toBe('b');
  expect(peekAfterFocus('a', 'b'), 'J / K / ↑ / ↓ / Tab moved the focus: the panel follows').toBe('b');
  expect(peekAfterFocus('a', 'a')).toBe('a');
  expect(peekAfterFocus(null, 'b'), 'moving never opens a closed preview').toBeNull();
});

test('FIX-X1 PM-RX4 #2 | the preview closes when the conditions changed and its task is not in the new result', () => {
  expect(peekSurvives('a', 'k1', 'k1', ['a', 'b'])).toBe(true);
  expect(peekSurvives('a', 'k1', 'k1', ['b']), 'same conditions, a refresh without it (it changed state): it stays open').toBe(true);
  expect(peekSurvives('a', 'k1', 'k2', ['a', 'c']), 'other conditions that still show it').toBe(true);
  expect(peekSurvives('a', 'k1', 'k2', ['c']), 'another project: the task is not there').toBe(false);
  expect(peekSurvives('a', 'k1', 'k2', []), 'an empty result').toBe(false);
  expect(peekSurvives(null, 'k1', 'k2', []), 'nothing open: nothing to keep').toBe(false);
  expect(peekSurvives('a', null, 'k2', ['c']), 'opened before any result was known').toBe(false);
});

test('FIX-X1 PM-RX1 #4 | milestone names are those of the newest read only: a name lost with a grant is not shown from memory', () => {
  const M1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', M2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const before = milestoneNames({ data: [{ value: M1, label: '機密里程碑' }, { value: M2, label: 'v2' }, { value: 'none', label: '沒有里程碑' }], failed: false });
  expect(before.get(M1)).toBe('機密里程碑');
  expect(before.has('none'), '「沒有里程碑」 is not a milestone').toBe(false);
  // the next read (the grant was revoked) does not list it any more
  const after = milestoneNames({ data: [{ value: M2, label: 'v2' }, { value: 'none', label: '沒有里程碑' }], failed: false });
  expect(after.has(M1), 'replaced, not added to').toBe(false);
  expect(after.get(M2)).toBe('v2');
  expect(milestoneNames({ data: undefined, failed: true }).size, 'refused: the choices were dropped').toBe(0);
  expect(milestoneNames({ data: [{ value: M1, label: '機密里程碑' }], failed: true }).size,
    'a read that failed cannot confirm the user may still see them: only the id from the address is shown').toBe(0);
  expect(milestoneNames({ failed: false }).size, 'not read yet').toBe(0);
});
