// PM-8 (X4): the parts of web/src/hotkeys.ts and web/src/palette.tsx that need no browser and no Engine. The full flows are
// tests/e2e/ui/PM8-*.spec.ts (run by the integrator).
import { expect, test } from '@playwright/test';
import { globalShortcut, isSingleKey, isTyping, modKeyLabel, moveIndex, peekCloses, SHORTCUTS, type KeyLike } from '../../web/src/hotkeys';
// The root tsconfig (which type-checks tests/) has no `jsx` option, so it cannot read a .tsx module (TS6142); web/src itself is
// type-checked by `npx tsc -p web`. The import is therefore untyped here (same as pm-project.spec.ts).
// @ts-ignore TS6142
import { activeIndex, flatItems, PAGES, paletteResults, paletteStatus, viewHref, visiblePages } from '../../web/src/palette';
// @ts-ignore TS6142
import { peekField, peekQuestions } from '../../web/src/peek';

type Item = { id: string; kind: string; label: string; hint?: string; href: string; state?: string };
type Section = { key: string; title: string; items: Item[] };

// A stand-in for a DOM element: just what the pure functions read.
const el = (tagName: string, o: { editable?: boolean; matches?: string[]; inside?: string[] } = {}) => ({
  tagName, isContentEditable: o.editable ?? false,
  matches: (sel: string) => sel.split(',').some((s) => (o.matches ?? []).includes(s.trim())),
  closest: (sel: string) => (sel.split(',').some((s) => [...(o.matches ?? []), ...(o.inside ?? [])].includes(s.trim())) ? {} : null),
});
const key = (k: string, target: KeyLike['target'], mods: Partial<KeyLike> = {}): KeyLike => ({ key: k, target, ...mods });
const body = el('BODY');

test('PM8-R12 | single-key shortcuts stay off while a text control has focus', () => {
  for (const tagName of ['INPUT', 'textarea', 'SELECT']) expect(isTyping({ tagName })).toBe(true);
  expect(isTyping({ tagName: 'DIV', isContentEditable: true })).toBe(true);
  expect(isTyping({ tagName: 'DIV' })).toBe(false);
  expect(isTyping({ tagName: 'BUTTON' })).toBe(false);
  expect(isTyping(null)).toBe(false);
});

test('PM8-R12 | isSingleKey: no modifier, no input method, no text control', () => {
  expect(isSingleKey(key('j', body))).toBe(true);
  expect(isSingleKey(key('?', body, { shiftKey: true })), 'Shift is how ? is typed').toBe(true);
  for (const t of [el('INPUT'), el('TEXTAREA'), el('SELECT'), el('DIV', { editable: true })]) expect(isSingleKey(key('j', t)), t.tagName).toBe(false);
  expect(isSingleKey(key('j', body, { ctrlKey: true }))).toBe(false);
  expect(isSingleKey(key('j', body, { metaKey: true }))).toBe(false);
  expect(isSingleKey(key('j', body, { altKey: true }))).toBe(false);
  expect(isSingleKey(key('j', body, { isComposing: true })), '注音 is still building a word').toBe(false);
  expect(isSingleKey(key('j', null))).toBe(true);
});

test('PM8-R1 PM8-R10 PM8-R11 | globalShortcut: Ctrl/Cmd+K anywhere, ? only outside text controls', () => {
  expect(globalShortcut(key('k', body, { ctrlKey: true }))).toBe('palette');
  expect(globalShortcut(key('K', body, { metaKey: true })), 'macOS Cmd+K').toBe('palette');
  expect(globalShortcut(key('k', el('INPUT'), { ctrlKey: true })), 'Ctrl+K is not a single key: it works in a search box').toBe('palette');
  expect(globalShortcut(key('k', body, { ctrlKey: true, altKey: true }))).toBeNull();
  expect(globalShortcut(key('k', body, { ctrlKey: true, isComposing: true }))).toBeNull();
  expect(globalShortcut(key('k', body))).toBeNull();
  expect(globalShortcut(key('?', body, { shiftKey: true }))).toBe('help');
  expect(globalShortcut(key('?', el('BUTTON'), { shiftKey: true }))).toBe('help');
  // R10: typing 「j」「?」 in a search box triggers nothing
  expect(globalShortcut(key('?', el('INPUT'), { shiftKey: true }))).toBeNull();
  expect(globalShortcut(key('j', el('INPUT')))).toBeNull();
  expect(globalShortcut(key('j', body))).toBeNull();
  expect(globalShortcut(key('?', el('TEXTAREA'), { shiftKey: true }))).toBeNull();
  expect(globalShortcut(key('?', body, { ctrlKey: true }))).toBeNull();
});

test('PM8-R7 PM8-R13 | peekCloses: Esc and Space close the preview from a row, a card, the panel or the page', () => {
  const row = el('TR', { matches: ['[data-task-id]'] });
  const card = el('ARTICLE', { matches: ['[data-task-id]'] });
  const previewButton = el('BUTTON', { matches: ['button'], inside: ['[data-task-id]'] });
  const panelButton = el('BUTTON', { matches: ['button'] });
  const panelLink = el('A', { matches: ['a[href]'] });
  const panelText = el('DIV');
  for (const k of ['Escape', ' ']) {
    expect(peekCloses(key(k, row), false), `${k} on a row`).toBe(true);
    expect(peekCloses(key(k, card), false), `${k} on a card`).toBe(true);
    expect(peekCloses(key(k, body), false), `${k} on the page`).toBe(true);
    expect(peekCloses(key(k, panelText), true), `${k} in the panel`).toBe(true);
    expect(peekCloses(key(k, el('INPUT')), false), `${k} in the search box`).toBe(false);
    expect(peekCloses(key(k, el('SELECT')), false), `${k} in a select`).toBe(false);
    expect(peekCloses(key(k, row, { ctrlKey: true }), false)).toBe(false);
    expect(peekCloses(key(k, el('BUTTON', { matches: ['button'] })), false), `${k} on a toolbar button elsewhere`).toBe(false);
  }
  // Esc from the row's own 預覽 button closes; Space there presses the button (README rule 5: buttons take Enter/Space)
  expect(peekCloses(key('Escape', previewButton), false)).toBe(true);
  expect(peekCloses(key(' ', previewButton), false)).toBe(false);
  // inside the panel, Space presses its buttons and links; Esc still closes
  expect(peekCloses(key(' ', panelButton), true)).toBe(false);
  expect(peekCloses(key(' ', panelLink), true)).toBe(false);
  expect(peekCloses(key('Escape', panelButton), true)).toBe(true);
  expect(peekCloses(key('j', row), false)).toBe(false);
  expect(peekCloses(key('Enter', row), false)).toBe(false);
});

test('PM8-R11 | the shortcut sheet lists every key of the work order', () => {
  const keys = SHORTCUTS.flatMap((s) => s.keys).join(' ');
  for (const k of ['Ctrl', 'K', 'Space', 'J', 'Enter', 'Esc', 'U', '?', '↑', '↓']) expect(keys, k).toContain(k);
  for (const s of SHORTCUTS) expect(s.label.length, `${s.keys.join('+')} has a description`).toBeGreaterThan(0);
});

test('PM8 | modKeyLabel and moveIndex', () => {
  expect(modKeyLabel('MacIntel')).toBe('⌘');
  expect(modKeyLabel('iPhone')).toBe('⌘');
  expect(modKeyLabel('Win32')).toBe('Ctrl');
  expect(modKeyLabel('Linux x86_64')).toBe('Ctrl');
  expect(moveIndex(0, 3, 1)).toBe(1);
  expect(moveIndex(2, 3, 1), 'wraps to the top').toBe(0);
  expect(moveIndex(0, 3, -1), 'wraps to the bottom').toBe(2);
  expect(moveIndex(-1, 3, 1)).toBe(0);
  expect(moveIndex(0, 0, 1)).toBe(-1);
});

test('PM8-R3 PM8-R4 | pages come from one table and hide the ones the user may not open', () => {
  const labels = (pages: { label: string }[]) => pages.map((p) => p.label);
  expect(labels(PAGES)).toEqual(['總覽', '收件匣', '任務', '專案', 'Agent 群組', 'Insights', '測試中心', 'Repo 設定']);
  expect(labels(visiblePages([]))).not.toContain('Repo 設定');
  expect(labels(visiblePages(null)), 'roles not read yet: nothing role-gated').not.toContain('Repo 設定');
  expect(labels(visiblePages(['fleet_admin']))).not.toContain('Repo 設定');
  expect(labels(visiblePages(['repo_admin']))).toContain('Repo 設定');
  expect(PAGES.find((p: { label: string }) => p.label === 'Repo 設定').path).toBe('/settings/repos');
  for (const p of PAGES as { path: string }[]) expect(p.path.startsWith('/')).toBe(true);
});

const projects = [{ id: 'p1', name: 'Alpha 計畫' }, { id: 'p2', name: 'Beta' }];
const tasks = [{ id: 't1', title: '修正登入', state: 'READY', project_name: 'Alpha 計畫' }];
const views = [{ id: 'v1', name: '我的待辦', query: 'state=READY&group=project', project_id: null, project_name: null },
  { id: 'v2', name: 'Alpha 共用', query: 'priority=1', project_id: 'p1', project_name: 'Alpha 計畫' }];

test('PM8-R4 | nothing typed: only the pages, in table order', () => {
  const s: Section[] = paletteResults({ q: '', roles: [], projects, tasks, views });
  expect(s.map((x) => x.key)).toEqual(['pages']);
  expect(s[0].items.map((i) => i.href)).toEqual(['/', '/inbox', '/tasks', '/projects', '/agents', '/insights', '/tests']);
  expect(paletteResults({ q: '   ', roles: [], projects, tasks, views }).map((x: Section) => x.key)).toEqual(['pages']);
});

test('PM8-R2 | a project name gives the project and the same sub-pages as the project tab row', () => {
  const s: Section[] = paletteResults({ q: 'alpha', roles: [], projects, tasks: [], views: [] });
  const proj = s.find((x) => x.key === 'projects')!;
  expect(proj.items[0]).toMatchObject({ kind: 'project', label: 'Alpha 計畫', href: '/tasks?project_id=p1' });
  expect(proj.items.slice(1).map((i) => [i.label, i.href])).toEqual([
    ['依賴圖', '/projects/p1/graph'], ['規格', '/projects/p1/specs'], ['里程碑', '/projects/p1/milestones'],
    ['Agent 指引', '/projects/p1/guidance'], ['Repository', '/projects/p1/repository']]);
  expect(proj.items.every((i) => i.kind === 'project' || i.hint === 'Alpha 計畫'), 'each sub-page says which project').toBe(true);
  expect(proj.items.some((i) => i.href.includes('p2')), '「包含」 matching: Beta does not contain alpha').toBe(false);
});

test('PM8-R1 PM8-R6 | tasks as the server found them (at most 8), views by name, pages by label; nothing found is empty', () => {
  const many = Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, title: `任務 ${i}`, state: 'DRAFT', project_name: 'Beta' }));
  const s: Section[] = paletteResults({ q: '任務', roles: [], projects, tasks: many, views });
  const t = s.find((x) => x.key === 'tasks')!;
  expect(t.items).toHaveLength(8);
  expect(t.items[0]).toMatchObject({ kind: 'task', label: '任務 0', href: '/tasks/t0', state: 'DRAFT', hint: 'Beta' });
  expect(s.find((x) => x.key === 'pages')!.items.map((i) => i.label), '「任務」 is also a page').toEqual(['任務']);

  const v: Section[] = paletteResults({ q: '待辦', roles: [], projects, tasks: [], views });
  expect(v.find((x) => x.key === 'views')!.items).toEqual([expect.objectContaining({ kind: 'view', label: '我的待辦',
    href: '/tasks?group=project&state=READY&view=v1' })]);
  expect(paletteResults({ q: 'zzz-none', roles: [], projects, tasks: [], views }), 'R6: no section at all').toEqual([]);
  expect(paletteResults({ q: 'repo', roles: [], projects, tasks: [], views: [] }), 'R3: a hidden page is not found').toEqual([]);
  expect(paletteResults({ q: 'repo', roles: ['repo_admin'], projects, tasks: [], views: [] })[0].items[0].href).toBe('/settings/repos');
});

test('PM8 | sections not loaded yet (null) are left out; flatItems keeps the on-screen order', () => {
  const s: Section[] = paletteResults({ q: 'a', roles: [], projects: null, tasks: null, views: null });
  expect(s.map((x) => x.key)).toEqual(['pages']);
  const all: Section[] = paletteResults({ q: 'alpha', roles: [], projects, tasks: [{ ...tasks[0], title: 'alpha 任務' }], views });
  expect(all.map((x) => x.key)).toEqual(['projects', 'tasks', 'views']);
  expect(flatItems(all).map((i: Item) => i.id)).toEqual(all.flatMap((x) => x.items.map((i) => i.id)));
  expect(new Set(flatItems(all).map((i: Item) => i.id)).size, 'ids are unique (they are the option ids)').toBe(flatItems(all).length);
});

test('PM8 | viewHref is the views.tsx address rule: the whole conditions plus view=<id>; a shared view carries its project', () => {
  expect(viewHref({ id: 'v1', query: 'state=READY' })).toBe('/tasks?state=READY&view=v1');
  expect(viewHref({ id: 'v1', query: '' }), 'never the bare short link').toBe('/tasks?layout=list&view=v1');
  expect(viewHref({ id: 'v1', query: 'state=READY', project_id: '11111111-1111-4111-8111-111111111111' })).toContain('project_id=11111111-1111-4111-8111-111111111111');
});

// ------------------------------------------------------------------ FIX-X4 (PM-RX4 review)
const allOk = { roles: 'ok', projects: 'ok', tasks: 'ok', views: 'ok' } as const;

test('PM8-R6 FIX-X4#3 | 「找不到」 only when every source the search reads has answered and nothing matched', () => {
  expect(paletteStatus('alpha', allOk, 0)).toEqual({ loading: false, empty: true, failed: [] });
  expect(paletteStatus('alpha', allOk, 3)).toEqual({ loading: false, empty: false, failed: [] });
  // a saved view matched but /views is still on its way: still searching, never 「找不到」
  expect(paletteStatus('alpha', { ...allOk, views: 'loading' }, 0)).toEqual({ loading: true, empty: false, failed: [] });
  expect(paletteStatus('alpha', { ...allOk, projects: 'loading' }, 2).loading).toBe(true);
  // a failed source is an error, not an empty result
  expect(paletteStatus('alpha', { ...allOk, views: 'failed' }, 0)).toEqual({ loading: false, empty: false, failed: ['views'] });
  expect(paletteStatus('alpha', { ...allOk, tasks: 'failed', projects: 'failed' }, 4).failed).toEqual(['projects', 'tasks']);
  // /me failing used to hide the role-gated pages silently: it is reported too
  expect(paletteStatus('', { ...allOk, roles: 'failed' }, 7)).toEqual({ loading: false, empty: false, failed: ['roles'] });
  // nothing typed: only the page list matters (a failed project read is reported once the user searches)
  expect(paletteStatus('', { ...allOk, projects: 'failed', tasks: 'failed' }, 7)).toEqual({ loading: false, empty: false, failed: [] });
  expect(paletteStatus('  ', { ...allOk, views: 'loading' }, 7).loading).toBe(false);
});

test('PM8-R1 FIX-X4#6 | the chosen item stays chosen when a late source inserts items above it', () => {
  const before = [{ id: 'page:/tasks' }, { id: 'task:a' }, { id: 'task:b' }];
  const after = [{ id: 'page:/tasks' }, { id: 'project:p1' }, { id: 'tab:p1:graph' }, { id: 'task:a' }, { id: 'task:b' }];
  expect(activeIndex(before, 'task:b')).toBe(2);
  expect(after[activeIndex(after, 'task:b')].id, 'same item, new index').toBe('task:b');
  expect(activeIndex(after, null), 'nothing chosen by hand: the first item').toBe(0);
  expect(activeIndex(after, 'task:gone'), 'the chosen item left the list: the first item').toBe(0);
  expect(activeIndex([], 'task:b')).toBe(-1);
});

test('PM8-R2 FIX-X4#5 | every project containing the text is listed (no cut at five); an exact name comes first', () => {
  const ps = [{ id: 'p5', name: '北區五' }, { id: 'p4', name: '北區四' }, { id: 'p3', name: '北區三' }, { id: 'p2', name: '北區二' },
    { id: 'p1', name: '北區一' }, { id: 'p0', name: '北區' }]; // newest first, as GET /projects returns them
  const s: Section[] = paletteResults({ q: '北區', roles: [], projects: ps, tasks: [], views: [] });
  const proj = s.find((x) => x.key === 'projects')!;
  const heads = proj.items.filter((i) => i.kind === 'project');
  expect(heads.map((i) => i.label)).toEqual(['北區', '北區五', '北區四', '北區三', '北區二', '北區一']);
  expect(proj.items.filter((i) => i.hint === '北區' && i.kind === 'tab').map((i) => i.href), 'the exact one still has its sub-pages')
    .toEqual(['/projects/p0/graph', '/projects/p0/specs', '/projects/p0/milestones', '/projects/p0/guidance', '/projects/p0/repository']);
  const many = Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, name: `Mass ${i}` }));
  expect(paletteResults({ q: 'mass', roles: [], projects: many, tasks: [], views: [] })[0].items.filter((i: Item) => i.kind === 'project'))
    .toHaveLength(30);
});

type Q = { id: string; state: string; prompt: string };
test('PM8-R9 FIX-X4#4 | the preview shows the open question, a loading line or an error: never silently nothing', () => {
  const q1: Q = { id: 'q1', state: 'open', prompt: '用哪個資料庫？' };
  const old: Q = { id: 'q0', state: 'answered', prompt: '舊問題' };
  expect(peekQuestions('q1', { data: { items: [old, q1] } })).toEqual({ status: 'ok', items: [q1] });
  expect(peekQuestions('q1', {}), 'first read still on its way').toEqual({ status: 'loading', items: [] });
  expect(peekQuestions('q1', { error: { status: 503 } }), 'first read failed').toEqual({ status: 'error', items: [] });
  // the task already names a new question but the list is from before it was asked
  expect(peekQuestions('q1', { data: { items: [old] } })).toEqual({ status: 'loading', items: [] });
  expect(peekQuestions('q1', { data: { items: [old] }, error: { status: 503 } })).toEqual({ status: 'error', items: [] });
  // answered: the task says no open question; a list from before the answer is not shown
  expect(peekQuestions(null, { data: { items: [q1] } })).toEqual({ status: 'none', items: [] });
  expect(peekQuestions(null, { error: { status: 503 } })).toEqual({ status: 'none', items: [] });
  // an Engine without the field: the list decides
  expect(peekQuestions(undefined, { data: { items: [old, q1] } })).toEqual({ status: 'ok', items: [q1] });
  expect(peekQuestions(undefined, { data: { items: [old] } })).toEqual({ status: 'none', items: [] });
  expect(peekQuestions(undefined, { error: { status: 503 } })).toEqual({ status: 'error', items: [] });
});

test('PM8-R7 FIX-X4#4 | project / milestone names: loading, error (retry), found, or not in the list', () => {
  const find = (d: { items: { id: string; name: string }[] }) => d.items.find((m) => m.id === 'm1')?.name;
  expect(peekField({}, find)).toEqual({ status: 'loading' });
  expect(peekField({ error: { status: 503 } }, find)).toEqual({ status: 'error' });
  expect(peekField({ data: { items: [{ id: 'm1', name: 'M1 改名後' }] } }, find)).toEqual({ status: 'ok', text: 'M1 改名後' });
  expect(peekField({ data: { items: [{ id: 'm1', name: 'M1' }] }, error: { status: 503 } }, find), 'a later failed poll keeps the name')
    .toEqual({ status: 'ok', text: 'M1' });
  expect(peekField({ data: { items: [] } }, find)).toEqual({ status: 'missing' });
});
