// X2 (PM-4 畫面): the parts of web/src/views.tsx that need no browser and no Engine. Pure functions are called directly;
// presentational components are rendered to static markup (react-dom/server, already a dependency). The full flows are
// tests/e2e/ui/PM4-*.spec.ts (run by the integrator).
import { expect, test } from '@playwright/test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiError } from '../../web/src/api';
// The root tsconfig (which type-checks tests/) has no `jsx` option, so it cannot read a .tsx module (TS6142); web/src itself is
// type-checked by `npx tsc -p web`. The import is therefore untyped here and the shapes are declared locally.
// @ts-ignore TS6142
import { ActionsBar, afterRead, arrivalRewrite, BUILTIN_VIEWS, conditionsOf, confirmedGone, isModified, isShortLink, menuActions, nameProblem, NAME_MAX, queryToSave, resolveView, saveErrorText, ShareField, sharedNote, shortLink, sidebarCollapsed, stillAt, ViewList, ViewSidebar, viewConditions, viewHref, viewIdOf, viewUrl, VIEWS_POLL_MS } from '../../web/src/views';

type SavedView = { id: string; name: string; project_id: string | null; project_name: string | null; query: string; can_edit: boolean };
type Resolution = { kind: string; view?: SavedView; modified?: boolean; url?: string };

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const V1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const V2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const V3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const mine: SavedView = { id: V1, name: '我的執行中', project_id: null, project_name: null, query: 'group=priority&state=RUNNING&state=READY', can_edit: true };
const shared: SavedView = { id: V2, name: '本週要看', project_id: P1, project_name: 'Alpha', query: 'state=FAILED', can_edit: false };
const plain: SavedView = { id: V3, name: '全部', project_id: null, project_name: null, query: '', can_edit: true };
const all = [mine, shared, plain];
/** `resolve(search)` uses the three views above; an explicit `undefined` means GET /views has not answered yet. */
const resolve = (search: string, ...rest: [(SavedView[] | undefined)?, (string | null)?]): Resolution =>
  resolveView(search, rest.length > 0 ? rest[0] : all, rest[1] ?? null);
const builtin = (id: string): SavedView => BUILTIN_VIEWS.find((v: SavedView) => v.id === id);
const noop = () => undefined;

// ---------------------------------------------------------------- built-in views
test('PM4-R2 內建的五個 view：名稱、id 與條件符合工作單的表', () => {
  expect(BUILTIN_VIEWS.map((v: SavedView) => [v.id, v.name])).toEqual([['builtin-active', '進行中'], ['builtin-attention', '需要處理'],
    ['builtin-hold', '等待放行'], ['builtin-merge', '等待合併'], ['builtin-done', '最近完成']]);
  const states = (id: string) => new URLSearchParams(viewConditions(builtin(id))).getAll('state').sort();
  expect(states('builtin-active')).toEqual(['LEASED', 'MERGE_PENDING', 'REVIEWING', 'REVIEW_QUEUED', 'RUNNING', 'VALIDATING', 'VALIDATION_QUEUED']);
  expect(states('builtin-attention')).toEqual(['FAILED', 'NEEDS_ATTENTION']);
  expect(states('builtin-hold')).toEqual(['HOLD']);
  expect(states('builtin-merge')).toEqual(['MERGE_PENDING']);
  expect(states('builtin-done')).toEqual(['DONE']);
  expect(new URLSearchParams(viewConditions(builtin('builtin-done'))).get('sort'), '最近更新 is the default sort: not written').toBeNull();
  for (const v of BUILTIN_VIEWS as SavedView[]) {
    expect(v.can_edit, `${v.name} cannot be changed`).toBe(false);
    expect(v.project_id).toBeNull();
  }
});

test('PM4-R2 內建 view 的選單只有「複製連結」，沒有重新命名與刪除', () => {
  for (const v of BUILTIN_VIEWS as SavedView[]) expect(menuActions(v)).toEqual(['copy']);
});

test('PM4-R4 選單：自己的 view 可以重新命名、複製連結、刪除；不能改的共用 view 只有複製連結', () => {
  expect(menuActions(mine)).toEqual(['rename', 'copy', 'delete']);
  expect(menuActions(shared)).toEqual(['copy']);
  expect(menuActions({ ...shared, can_edit: true }), 'the project owner').toEqual(['rename', 'copy', 'delete']);
});

// ---------------------------------------------------------------- address ↔ view (R13)
test('PM4-R13 目前的條件：去掉 view、鍵與值排序、預設值不算', () => {
  expect(viewIdOf(`view=${V1}&state=RUNNING`)).toBe(V1);
  expect(viewIdOf('state=RUNNING')).toBeNull();
  expect(viewIdOf('view=')).toBeNull();
  expect(conditionsOf(`view=${V1}`)).toBe('');
  expect(conditionsOf(`view=${V1}&state=RUNNING&state=READY&group=priority`)).toBe('group=priority&state=READY&state=RUNNING');
  expect(conditionsOf('state=READY&state=RUNNING'), 'the order of the values of one field does not matter')
    .toBe(conditionsOf('state=RUNNING&state=READY'));
  expect(conditionsOf('sort=updated_at&group=state&layout=list'), 'defaults written out are still the default screen').toBe('');
  expect(conditionsOf('?state=DONE'), 'a leading ? is accepted').toBe('state=DONE');
  expect(conditionsOf('sort=-priority&state=DONE'), 'the sort is part of the view (R1)').not.toBe(conditionsOf('state=DONE'));
  expect(conditionsOf('layout=board&state=DONE')).not.toBe(conditionsOf('state=DONE'));
});

test('PM4-R13 view 存的條件：共用的 view 一律只看自己的專案', () => {
  expect(viewConditions(mine)).toBe('group=priority&state=READY&state=RUNNING');
  expect(viewConditions(shared)).toBe(`project_id=${P1}&state=FAILED`);
  expect(viewConditions(plain)).toBe('');
});

test('PM4-R13 點 view 的網址帶完整條件，view=<id> 只標示來源；複製的連結是短連結', () => {
  expect(viewHref(mine)).toBe(`/tasks?group=priority&state=READY&state=RUNNING&view=${V1}`);
  expect(viewHref(shared)).toBe(`/tasks?project_id=${P1}&state=FAILED&view=${V2}`);
  // FIX-X2: was `/tasks?view=${V3}`. An address on a view always writes its screen out (here one default), so `view=<id>`
  // alone is always a short link that gets completed and the task page never waits on one in vain (PM-RX1 #3).
  expect(viewHref(plain)).toBe(`/tasks?layout=list&view=${V3}`);
  expect(viewHref(builtin('builtin-hold'))).toBe('/tasks?state=HOLD&view=builtin-hold');
  expect(shortLink(mine, 'https://cc.example')).toBe(`https://cc.example/tasks?view=${V1}`);
  expect(shortLink(builtin('builtin-done'), 'https://cc.example')).toBe('https://cc.example/tasks?view=builtin-done');
});

test('PM4-R13 view=<id> 單獨出現：取 view 的條件（補成完整網址）', () => {
  const r = resolve(`view=${V1}`);
  expect(r.kind).toBe('expand');
  expect(r.url).toBe(viewHref(mine));
  expect(resolve('view=builtin-active')).toMatchObject({ kind: 'expand', url: viewHref(builtin('builtin-active')) });
  expect(resolve('view=builtin-active', undefined), 'a built-in view needs no answer from the server').toMatchObject({ kind: 'expand' });
  expect(resolve(`view=${V2}`), 'shared: its project is added').toMatchObject({ kind: 'expand', url: `/tasks?project_id=${P1}&state=FAILED&view=${V2}` });
  // FIX-X2: was `active` on the short address itself; now also this short link is completed (see viewHref(plain) above)
  expect(resolve(`view=${V3}`), 'a view that stores the default screen: one default is written out')
    .toMatchObject({ kind: 'expand', url: `/tasks?layout=list&view=${V3}` });
  expect(resolve(`layout=list&view=${V3}`), 'and that address is the view, unmodified').toMatchObject({ kind: 'active', view: plain, modified: false });
});

test('PM4-R13 帶有其他參數：完全依網址，並判斷是否「已修改」', () => {
  expect(resolve(`view=${V1}&state=READY&state=RUNNING&group=priority`)).toMatchObject({ kind: 'active', view: mine, modified: false });
  expect(resolve(`view=${V1}&state=RUNNING&group=priority`), 'one state removed').toMatchObject({ kind: 'active', view: mine, modified: true });
  expect(resolve(`view=${V1}&state=RUNNING&state=READY&group=priority&sort=-priority`), 'other sort').toMatchObject({ kind: 'active', modified: true });
  expect(resolve(`view=${V1}&state=DONE`), 'the address wins: nothing is taken from the view').toMatchObject({ kind: 'active', modified: true });
  expect(resolve(`view=${V2}&state=FAILED&project_id=${P1}`)).toMatchObject({ kind: 'active', view: shared, modified: false });
  expect(resolve(`view=${V2}&state=FAILED&project_id=${P2}`), 'another project than the shared view’s').toMatchObject({ kind: 'active', modified: true });
  expect(resolve(`view=${V2}&state=FAILED`), 'the project filter removed').toMatchObject({ kind: 'active', modified: true });
  expect(isModified(`view=${V1}&state=READY&state=RUNNING&group=priority`, mine)).toBe(false);
  expect(isModified(`state=RUNNING&group=priority`, mine)).toBe(true);
  expect(resolve('state=RUNNING').kind, 'no view in the address').toBe('none');
  expect(resolve('').kind).toBe('none');
});

// FIX-X2 (PM-RX2 #2): the expectation here used to be `detach` → /tasks, which dropped the view, 「已修改」 and 「更新檢視」 at
// the moment the last condition was removed. The review asks for that expectation to be replaced, not kept.
test('PM4-R13 PM4-R3 在 view 上把最後一個條件清掉：留在這個 view（明寫預設值），不會被當成短連結再補回去', () => {
  const before = `view=${V1}&state=RUNNING`;
  expect(resolve(`view=${V1}`, all, before), 'the view stays the source; a default is written out so the address is no short link')
    .toMatchObject({ kind: 'keep', view: mine, url: `/tasks?layout=list&view=${V1}` });
  expect(resolve(`layout=list&view=${V1}`), 'that address: the default screen on the view, so the view can be updated to it')
    .toMatchObject({ kind: 'active', view: mine, modified: true });
  expect(resolve(`layout=list&view=${V1}`, all, `view=${V1}`), 'also right after the rewrite').toMatchObject({ kind: 'active', modified: true });
  expect(resolve(`view=${V1}`, all, `layout=list&view=${V1}`), 'the written default removed again (看板 → 清單): still not a short link')
    .toMatchObject({ kind: 'keep', url: `/tasks?layout=list&view=${V1}` });
  expect(resolve(`view=${V1}`, all, `view=${V2}&state=FAILED`), 'arriving from another view is a short link').toMatchObject({ kind: 'expand' });
  expect(resolve(`view=${V1}`, all, 'state=RUNNING'), 'arriving from no view is a short link').toMatchObject({ kind: 'expand' });
  expect(resolve(`view=${V1}`, all, null), 'a pasted short link').toMatchObject({ kind: 'expand' });
  expect(resolve(`view=${V3}`, all, `view=${V3}&state=RUNNING`), 'a view of the default screen: back to its own address')
    .toMatchObject({ kind: 'keep', url: viewHref(plain) });
  expect(resolve(viewHref(plain).split('?')[1], all, `view=${V3}`), 'which is the view, unmodified').toMatchObject({ kind: 'active', modified: false });
});

test('PM4-R13 明寫的預設值不是短連結：?view=<id>&layout=list 完全依網址，不補回 view 的條件 (PM-RX2 #2)', () => {
  expect(isShortLink(`view=${V1}`)).toBe(true);
  expect(isShortLink(`?view=${V1}`)).toBe(true);
  expect(isShortLink(`view=${V1}&utm_source=mail`), 'a key that is not a condition does not make it a screen').toBe(true);
  expect(isShortLink(`view=${V1}&state=`), 'an empty value is nothing written').toBe(true);
  for (const written of ['layout=list', 'sort=updated_at', 'group=state', 'state=DRAFT', 'q=x', 'collapsed=DRAFT'])
    expect(isShortLink(`view=${V1}&${written}`), written).toBe(false);
  expect(isShortLink('state=DRAFT'), 'no view').toBe(false);
  expect(isShortLink('')).toBe(false);
  for (const written of ['layout=list', 'sort=updated_at', 'group=state'])
    expect(resolve(`view=${V1}&${written}`), `${written}: the address is the screen`).toMatchObject({ kind: 'active', view: mine, modified: true });
  expect(resolve('view=builtin-hold&layout=list')).toMatchObject({ kind: 'active', modified: true });
  expect(resolve(`view=${V3}&layout=list`), 'a view that stores the default screen').toMatchObject({ kind: 'active', modified: false });
  for (const v of all) expect(isShortLink(viewHref(v).split('?')[1]), `${v.name}: a view's own address is never a short link`).toBe(false);
});

test('PM4-R9 view 不存在：清單還沒讀到時先等；讀到後沒有就是「已不存在」', () => {
  const gone = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  expect(resolve(`view=${gone}`, undefined).kind).toBe('loading');
  expect(resolve(`view=${gone}`, all).kind).toBe('missing');
  expect(resolve(`view=${gone}&state=RUNNING`, all).kind, 'also with conditions in the address').toBe('missing');
  expect(resolve('view=builtin-nope', undefined).kind, 'not an id the server could know: no need to wait').toBe('missing');
  expect(resolve('view=%3Cscript%3E', undefined).kind).toBe('missing');
});

// ---------------------------------------------------------------- saving
test('PM4-R1 儲存的 query：目前的完整條件，不含 view；共用的不含 project_id', () => {
  const search = `view=${V1}&state=RUNNING&project_id=${P1}&group=agent&layout=board&sort=-priority&q=登入&collapsed=none`;
  const q = queryToSave(search, null);
  expect(new URLSearchParams(q).has('view')).toBe(false);
  expect(conditionsOf(q), 'saving and applying gives the same screen').toBe(conditionsOf(search));
  const sharedQ = queryToSave(search, P1);
  expect(new URLSearchParams(sharedQ).has('project_id'), 'the server answers 400 otherwise (R6)').toBe(false);
  expect(viewConditions({ id: V2, name: 'x', project_id: P1, project_name: 'Alpha', query: sharedQ, can_edit: true })).toBe(conditionsOf(search));
  const allowed = ['project_id', 'state', 'priority', 'agent_id', 'milestone_id', 'q', 'sort', 'group', 'layout', 'collapsed'];
  for (const k of new URLSearchParams(queryToSave(`${search}&foo=1&view=x`, null)).keys()) expect(allowed, `key ${k} is one the server accepts`).toContain(k);
  expect(queryToSave('', null)).toBe('');
});

test('PM4 儲存對話框：共用給專案而目前的篩選含有其他專案時要說明', () => {
  expect(sharedNote(`project_id=${P1}&project_id=${P2}`, P1)).toBe(true);
  expect(sharedNote(`project_id=${P2}`, P1)).toBe(true);
  expect(sharedNote(`project_id=${P1}`, P1)).toBe(false);
  expect(sharedNote('state=RUNNING', P1), 'no project filter: nothing is taken away from the user’s view of it').toBe(false);
  expect(sharedNote(`project_id=${P2}`, null), '只有我').toBe(false);
});

test('PM4-R12 名稱：1 到 60 個字（以字元計，與後端相同），前後空白不算', () => {
  expect(NAME_MAX).toBe(60);
  expect(nameProblem('')).toBe('empty');
  expect(nameProblem('   ')).toBe('empty');
  expect(nameProblem('我的檢視')).toBeNull();
  expect(nameProblem('字'.repeat(60))).toBeNull();
  expect(nameProblem(` ${'字'.repeat(60)} `)).toBeNull();
  expect(nameProblem('字'.repeat(61))).toBe('long');
  expect(nameProblem('😀'.repeat(60)), 'an astral character is one character').toBeNull();
  expect(nameProblem('😀'.repeat(61))).toBe('long');
});

test('PM4 儲存失敗的說明：上限用伺服器的說明，其餘是一句看得懂的話', () => {
  expect(saveErrorText(new ApiError(409, 'view_limit', '你已經有 50 個自己的檢視（上限），請先刪除不用的。'))).toBe('你已經有 50 個自己的檢視（上限），請先刪除不用的。');
  expect(saveErrorText(new ApiError(400, 'validation_failed', '檢視的條件太長（上限 2000 個字）。'))).toBe('檢視的條件太長（上限 2000 個字）。');
  expect(saveErrorText(new ApiError(0, 'offline', 'Engine 無法連線'))).toContain('無法連線');
  expect(saveErrorText(new ApiError(403, 'forbidden', 'owner role required'))).toContain('owner');
  expect(saveErrorText(new ApiError(404, 'not_found', 'view not found'))).toContain('不存在');
  expect(saveErrorText(new ApiError(500, 'internal', 'boom'))).toContain('internal');
});

// ---------------------------------------------------------------- markup
const list = (over: Record<string, unknown>) => renderToStaticMarkup(createElement(ViewList, { views: all, status: 'ready', activeId: null,
  modified: false, go: noop, onAction: noop, onRetry: noop, ...over }));
const count = (html: string, needle: string) => html.split(needle).length - 1;

test('PM4-R2 清單分三段：內建五個、我的、專案共用（後面有專案名稱）；目前的 view 有標示', () => {
  const html = list({ activeId: V1 });
  expect(count(html, 'data-testid="view-section"')).toBe(3);
  expect(html.indexOf('data-section="builtin"')).toBeLessThan(html.indexOf('data-section="mine"'));
  expect(html.indexOf('data-section="mine"')).toBeLessThan(html.indexOf('data-section="shared"'));
  expect(count(html, 'data-kind="builtin"')).toBe(5);
  expect(count(html, 'data-kind="mine"')).toBe(2);
  expect(count(html, 'data-kind="shared"')).toBe(1);
  for (const name of ['進行中', '需要處理', '等待放行', '等待合併', '最近完成', '我的執行中', '本週要看', 'Alpha']) expect(html).toContain(name);
  expect(count(html, 'data-active="true"')).toBe(1);
  expect(count(html, 'aria-current="page"')).toBe(1);
  expect(html).toContain(`href="${viewHref(mine).replace(/&/g, '&amp;')}"`);
  expect(count(html, 'data-testid="view-menu"'), 'every item has its ⋯ menu').toBe(8);
  expect(html, 'the icon button has a name').toContain('「我的執行中」的選項');
});

test('PM4-R3 目前的 view 與存的不同時，名稱旁有「已修改」', () => {
  expect(list({ activeId: V1, modified: true })).toContain('data-testid="view-item-modified"');
  expect(list({ activeId: V1, modified: false })).not.toContain('data-testid="view-item-modified"');
  expect(count(list({ activeId: V1, modified: true }), 'data-testid="view-item-modified"'), 'only on the current one').toBe(1);
});

test('PM4 清單的三種狀態：載入中、空白（下一步）、錯誤（重試）；內建的一律在', () => {
  const loading = list({ views: undefined, status: 'loading' });
  expect(loading).toContain('data-testid="views-loading"');
  expect(count(loading, 'data-kind="builtin"')).toBe(5);
  const empty = list({ views: [], status: 'ready' });
  expect(empty).toContain('data-testid="views-empty"');
  expect(empty).toContain('儲存檢視');
  expect(empty, 'no empty 專案共用 section').not.toContain('data-section="shared"');
  const error = list({ views: undefined, status: 'error' });
  expect(error).toContain('data-testid="views-error"');
  expect(error).toContain('data-testid="views-error-retry"');
  expect(count(error, 'data-kind="builtin"')).toBe(5);
  expect(list({ views: all, status: 'error' }), 'a failed refresh keeps the list that was read before').not.toContain('data-testid="views-error"');
});

const bar = (res: Resolution, search = '') => renderToStaticMarkup(createElement(ActionsBar, { res, search, onSave: noop, onUpdate: noop, busy: false, error: null }));

test('PM4-R1 沒有選 view：有條件時出現「儲存檢視」；預設畫面沒有東西可存', () => {
  const html = bar({ kind: 'none' }, 'state=RUNNING');
  expect(html).toContain('data-testid="view-save"');
  expect(html).toContain('儲存檢視');
  expect(html).not.toContain('data-testid="view-update"');
  expect(html).not.toContain('data-testid="view-modified"');
  expect(bar({ kind: 'none' }, '')).not.toContain('data-testid="view-save"');
  expect(bar({ kind: 'none' }, 'sort=updated_at')).not.toContain('data-testid="view-save"');
});

test('PM4-R3 在自己的 view 上：沒改時沒有按鈕；改了之後是「已修改」「更新檢視」「另存新檢視」', () => {
  const same = bar({ kind: 'active', view: mine, modified: false }, viewConditions(mine));
  for (const id of ['view-modified', 'view-update', 'view-save', 'view-save-as']) expect(same).not.toContain(`data-testid="${id}"`);
  const changed = bar({ kind: 'active', view: mine, modified: true }, 'state=DONE');
  expect(changed).toContain('data-testid="view-modified"');
  expect(changed).toContain('已修改');
  expect(changed).toContain('我的執行中');
  expect(changed).toContain('data-testid="view-update"');
  expect(changed).toContain('更新檢視');
  expect(changed).toContain('data-testid="view-save-as"');
  expect(changed).toContain('另存新檢視');
  expect(changed).not.toContain('data-testid="view-save"');
});

test('PM4-R2 PM4-R4 在不能改的 view 上（內建、別人的共用）：改了之後只有「已修改」與「儲存檢視」', () => {
  for (const v of [builtin('builtin-active'), shared]) {
    const changed = bar({ kind: 'active', view: v, modified: true }, 'state=DONE');
    expect(changed).toContain('data-testid="view-modified"');
    expect(changed).toContain('data-testid="view-save"');
    expect(changed).not.toContain('data-testid="view-update"');
    expect(changed).not.toContain('data-testid="view-save-as"');
    expect(bar({ kind: 'active', view: v, modified: false }, viewConditions(v))).not.toContain('<button');
  }
});

test('PM4 還在判斷是哪個 view（載入中、短連結、已不存在）時不顯示按鈕', () => {
  for (const kind of ['loading', 'expand', 'keep', 'missing']) expect(bar({ kind, view: mine, url: '/tasks' }, 'state=RUNNING')).not.toContain('<button');
});

// ================================================================ FIX-X2 (reviews PM-RX2, PM-RX1 #3 #6)
// ---------------------------------------------------------------- PM-RX2 #1: a short link is completed during the first render
test('PM4-R8 PM4-R13 進頁面時就能決定的網址：內建短連結補成完整條件；不可能存在的 id 回預設畫面 (PM-RX2 #1)', () => {
  expect(arrivalRewrite('?view=builtin-hold')).toEqual({ url: '/tasks?state=HOLD&view=builtin-hold', missing: false });
  expect(arrivalRewrite('view=builtin-done')).toEqual({ url: '/tasks?state=DONE&view=builtin-done', missing: false });
  expect(arrivalRewrite('view=abc&state=DONE'), 'not an id the server could know, with conditions').toEqual({ url: '/tasks', missing: true });
  expect(arrivalRewrite('view=abc')).toEqual({ url: '/tasks', missing: true });
  expect(arrivalRewrite(`view=${V1}`), 'a saved view waits for GET /views').toBeNull();
  expect(arrivalRewrite('view=builtin-hold&state=HOLD'), 'already complete').toBeNull();
  expect(arrivalRewrite('view=builtin-hold&layout=list'), 'the address is the screen').toBeNull();
  expect(arrivalRewrite('state=DRAFT')).toBeNull();
  expect(arrivalRewrite('')).toBeNull();
});

type FakeWindow = { location: { pathname: string; search: string; origin: string }; history: { state: unknown }; events: number };
/** Just enough of `window` for the first render (no effect runs in a static render). */
function fakeWindow(address: string, opts: { narrow?: boolean; stored?: string | null } = {}): FakeWindow {
  let url = new URL(address, 'http://cc.test');
  const w = {
    events: 0,
    location: { get pathname() { return url.pathname; }, get search() { return url.search; }, origin: 'http://cc.test' },
    history: {
      state: null as unknown,
      replaceState(state: unknown, _t: string, to: string) { url = new URL(to, url); w.history.state = state; },
      pushState(state: unknown, _t: string, to: string) { url = new URL(to, url); w.history.state = state; },
    },
    dispatchEvent() { w.events += 1; return true; },
    addEventListener: noop, removeEventListener: noop,
    localStorage: { getItem: () => opts.stored ?? null, setItem: noop },
    matchMedia: () => ({ matches: opts.narrow ?? false, addEventListener: noop, removeEventListener: noop }),
  };
  (globalThis as unknown as { window?: unknown }).window = w;
  return w;
}
const sidebar = () => renderToStaticMarkup(createElement(ViewSidebar, { go: noop }));
test.afterEach(() => { delete (globalThis as unknown as { window?: unknown }).window; });

test('PM4-R8 冷開內建短連結：側欄第一次 render 就把網址補齊，之後才 render 的元件讀到的已是完整條件 (PM-RX2 #1, PM-RX1 #3)', () => {
  const w = fakeWindow('/tasks?view=builtin-hold');
  const html = sidebar();
  expect(w.location.search, 'completed synchronously, before any effect').toBe('?state=HOLD&view=builtin-hold');
  expect(w.location.pathname).toBe('/tasks');
  expect(html).toMatch(/data-view-id="builtin-hold"[^>]*data-active="true"/);
  expect(html).not.toContain('data-testid="view-missing"');
  const again = sidebar(); // StrictMode renders twice: the second time there is nothing left to rewrite
  expect(w.location.search).toBe('?state=HOLD&view=builtin-hold');
  expect(again).toMatch(/data-view-id="builtin-hold"[^>]*data-active="true"/);
});

test('PM4-R9 冷開格式不對的 id（帶著非預設條件）：第一次 render 就回到 /tasks 並顯示「已不存在」 (PM-RX2 #1)', () => {
  const w = fakeWindow('/tasks?view=abc&state=DONE');
  const html = sidebar();
  expect(w.location.pathname + w.location.search).toBe('/tasks');
  expect(html).toContain('data-testid="view-missing"');
  expect(html).toContain('這個檢視已不存在');
  expect(html).not.toContain('data-active="true"');
  expect(sidebar(), 'the second StrictMode render still says so').toContain('data-testid="view-missing"');
});

test('PM4 冷開已是完整的網址或自己存的 view：第一次 render 不改網址', () => {
  for (const address of ['/tasks', '/tasks?state=DRAFT', `/tasks?view=${V1}`, '/tasks?state=HOLD&view=builtin-hold']) {
    const w = fakeWindow(address);
    sidebar();
    expect(w.location.pathname + w.location.search, address).toBe(address);
    expect(w.history.state, address).toBeNull();
  }
});

// ---------------------------------------------------------------- PM-RX2 #4 #6: what was read, and when a view is really gone
test('PM4-R9 讀取結果：成功換成新清單；暫時失敗保留舊清單並記下錯誤；被拒絕就清空 (PM-RX2 #6)', () => {
  const none = { seq: 0 };
  const first = afterRead(none, 1, all);
  expect(first).toEqual({ items: all, seq: 1 });
  const failed = afterRead(first, 2, new ApiError(500, 'internal', 'boom'));
  expect(failed.items, 'the list read before stays on screen').toBe(all);
  expect(failed.seq, 'but it is still the answer of the first read').toBe(1);
  expect(failed.error?.status).toBe(500);
  const back = afterRead(failed, 3, [mine]);
  expect(back).toEqual({ items: [mine], seq: 3 });
  expect(back.error, 'a good read clears the warning').toBeUndefined();
  for (const status of [401, 403, 404]) {
    const refused = afterRead(first, 2, new ApiError(status, 'refused', 'no'));
    expect(refused.items, `${status}: nothing of another session stays`).toBeUndefined();
    expect(refused.seq).toBe(0);
    expect(refused.error?.status).toBe(status);
  }
  expect(afterRead(none, 1, new ApiError(0, 'offline', 'x')).items, 'nothing read yet').toBeUndefined();
  expect(VIEWS_POLL_MS, 'the shared refresh rate (README UX 規則 7)').toBe(5000);
});

test('PM4-R9 「已不存在」只在這個網址出現之後開始的成功讀取查無此 view 時才成立：成功、失敗、成功 (PM-RX2 #4)', () => {
  const gone = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  let snap = afterRead({ seq: 0 }, 1, all);                         // read 1 succeeded before the address named the view
  const since = 2;                                                  // the address appears: only read 2 or later may decide
  expect(confirmedGone(gone, snap, since), 'an older list may simply not know a newer view').toBe(false);
  snap = afterRead(snap, 2, new ApiError(500, 'internal', 'boom')); // the confirming read fails
  expect(confirmedGone(gone, snap, since), 'a failed read decides nothing').toBe(false);
  snap = afterRead(snap, 3, all);                                   // the next refresh succeeds
  expect(confirmedGone(gone, snap, since), 'the newest good read does not have it: gone').toBe(true);
  expect(confirmedGone(V1, snap, since), 'a view that is there').toBe(false);
  expect(confirmedGone(gone, { seq: 0 }, 1), 'nothing read').toBe(false);
  expect(confirmedGone(gone, afterRead({ seq: 0 }, 1, all), 1), 'cold open: the first read started with the address on screen').toBe(true);
});

// ---------------------------------------------------------------- PM-RX2 #5: a late answer
test('PM4-R12 送出後的回應只在畫面還停在送出時的網址才帶人過去 (PM-RX2 #5)', () => {
  expect(stillAt('/tasks', 'state=DRAFT', { pathname: '/tasks', search: '?state=DRAFT' })).toBe(true);
  expect(stillAt('/tasks', 'q=a+b', { pathname: '/tasks', search: '?q=a%20b' }), 'the same address in another spelling').toBe(true);
  expect(stillAt('/tasks', '', { pathname: '/tasks', search: '' })).toBe(true);
  expect(stillAt('/tasks', 'state=DRAFT', { pathname: '/tasks', search: '?state=DONE' }), 'the conditions were changed meanwhile').toBe(false);
  expect(stillAt('/tasks', 'state=DRAFT', { pathname: '/inbox', search: '?state=DRAFT' }), 'the user left the page').toBe(false);
});

// ---------------------------------------------------------------- PM-RX2 #7: 共用給專案 has its three states
const share = (owned: unknown) => renderToStaticMarkup(createElement(ShareField, { owned, value: '', onChange: noop, onRetry: noop }));
test('PM4-R4 「共用給專案」：讀取中有提示、失敗可以原地重試、不是 owner 就不顯示 (PM-RX2 #7)', () => {
  const loading = share(undefined);
  expect(loading).toContain('data-testid="view-save-share-loading"');
  expect(loading).not.toContain('<select');
  const failed = share('failed');
  expect(failed).toContain('data-testid="view-save-share-failed"');
  expect(failed).toContain('data-testid="view-save-share-retry"');
  expect(failed).toContain('type="button"');
  expect(failed).toContain('重試');
  expect(share([]), 'owner of no project: no drop-down (PM-4 畫面)').toBe('');
  const ready = share([{ id: P1, name: 'Alpha' }, { id: P2, name: 'Beta' }]);
  expect(ready).toContain('data-testid="view-save-share"');
  expect(ready).toContain('只有我');
  expect(ready).toContain('Alpha');
  expect(ready).toContain('Beta');
  expect(ready).not.toContain('view-save-share-loading');
});

// ---------------------------------------------------------------- PM-RX1 #6: the sidebar on a narrow board
test('PM3-R10 窄視窗的看板預設收合側欄；使用者選過就照使用者的 (PM-RX1 #6)', () => {
  expect(sidebarCollapsed(null, 'board', true), 'board under 1280px, never chosen').toBe(true);
  expect(sidebarCollapsed(null, 'board', false), 'board at 1280px or wider').toBe(false);
  expect(sidebarCollapsed(null, 'list', true), 'the list has room').toBe(false);
  expect(sidebarCollapsed('0', 'board', true), 'expanded by hand: stays expanded').toBe(false);
  expect(sidebarCollapsed('1', 'list', false), 'collapsed by hand').toBe(true);
  expect(sidebarCollapsed('1', 'board', true)).toBe(true);
  expect(sidebarCollapsed('x', 'board', true), 'an unreadable stored value is no choice').toBe(true);
});

test('PM3-R10 側欄的第一次 render：窄視窗的看板收合、寬視窗展開、清單展開、手動展開優先 (PM-RX1 #6)', () => {
  const collapsed = (address: string, opts: { narrow?: boolean; stored?: string | null }) => {
    fakeWindow(address, opts);
    return /data-testid="view-sidebar"[^>]*data-collapsed="true"/.test(sidebar());
  };
  expect(collapsed('/tasks?layout=board', { narrow: true })).toBe(true);
  expect(collapsed('/tasks?layout=board', { narrow: false })).toBe(false);
  expect(collapsed('/tasks', { narrow: true })).toBe(false);
  expect(collapsed('/tasks?layout=board', { narrow: true, stored: '0' })).toBe(false);
  expect(collapsed('/tasks', { narrow: false, stored: '1' })).toBe(true);
  expect(collapsed('/tasks?view=abc&layout=board', { narrow: true }), 'the 「已不存在」 notice must be readable').toBe(false);
});

// ---------------------------------------------------------------- 整合者補充: one function for a view's address
test('PM4-R13 viewUrl(view)：給命令面板等其他元件用的 view 網址，與側欄點 view 相同', () => {
  expect(viewUrl(mine)).toBe(`/tasks?group=priority&state=READY&state=RUNNING&view=${V1}`);
  expect(viewUrl(shared), 'a shared view is always applied to its project').toBe(`/tasks?project_id=${P1}&state=FAILED&view=${V2}`);
  expect(viewUrl({ id: V1, query: 'state=RUNNING' }), 'only id and query are needed for a view of mine').toBe(`/tasks?state=RUNNING&view=${V1}`);
  expect(viewUrl({ id: V2, query: 'state=FAILED', project_id: P1, name: 'x', project_name: 'Alpha' })).toBe(viewUrl(shared));
  expect(viewUrl(plain), 'a view of the default screen writes one default out').toBe(`/tasks?layout=list&view=${V3}`);
  expect(viewUrl({ id: V3, query: 'sort=updated_at&group=state' }), 'defaults stored by hand are the default screen too').toBe(`/tasks?layout=list&view=${V3}`);
  for (const v of [...all, ...(BUILTIN_VIEWS as SavedView[])]) {
    expect(viewUrl(v)).toBe(viewHref(v));
    expect(resolveView(viewUrl(v).split('?')[1] ?? '', all), `${v.name}: its own address is the view, unmodified`).toMatchObject({ kind: 'active', modified: false });
  }
});
