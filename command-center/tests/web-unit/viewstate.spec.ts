// PM-2 (ADR-0028 §3): the task page's state lives in the query string. These are the pure functions behind it
// (web/src/viewstate.ts), with the relative-time helper every PM list shares (`ago`, handed to pages by web/src/controls.tsx).
import { expect, test } from '@playwright/test';
import { mergeSearch } from '../../web/src/route';
import { FLOW_ORDER } from '../../web/src/stages';
import { ago, CLEAR_FILTERS, DEFAULT_COLUMNS, DEFAULT_VIEW, groupKey, hasFilters, orderGroups, parseColumns, parseView, sectionsOf,
  serializeColumns, tasksQuery, toggleValue, viewParams, viewToSearch, type TaskItem } from '../../web/src/viewstate';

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
