// W8 (PM-9 畫面、PM-7 里程碑頁): the parts of web/src/guidance.tsx and web/src/milestones.tsx that need no browser and no Engine.
// Pure functions are called directly; presentational components are rendered to static markup (react-dom/server, already a
// dependency). The full flows are tests/e2e/ui/PM9-*.spec.ts and PM7-*.spec.ts (run by the integrator).
import { expect, test } from '@playwright/test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiError } from '../../web/src/api';
// The root tsconfig (which type-checks tests/) has no `jsx` option, so it cannot read a .tsx module (TS6142); web/src itself is
// type-checked by `npx tsc -p web`. The two imports are therefore untyped here and the props are declared locally.
// @ts-ignore TS6142
import { charCount, createLeaveGuard, draftAfterSave, draftStatus, editDraft, GuidanceEditor, GUIDANCE_MAX, saveErrorText } from '../../web/src/guidance';
// @ts-ignore TS6142
import { AddMilestone, HEALTH_LABEL, HealthBadge, MilestoneEditRow, milestonePatch, MilestoneRow, milestoneErrorText, NAME_MAX, nameProblem, NextMilestone, overdueText, progressText, rowMode, StatusNoteForm, tasksHref } from '../../web/src/milestones';
import { NAV_EVENT } from '../../web/src/route';

type EditorProps = { canEdit: boolean; saved: string; draft: string; busy: boolean; onDraft: (t: string) => void; onSave: () => void };
type Milestone = { id: string; name: string; target_date: string | null; done: number; total: number; overdue: boolean; overdue_days: number };
const noop = () => undefined;
const editor = (over: Partial<EditorProps>) => renderToStaticMarkup(createElement(GuidanceEditor, {
  canEdit: true, saved: '', draft: '', busy: false, onDraft: noop, onSave: noop, ...over }));
const M: Milestone = { id: 'm1', name: 'v1', target_date: '2026-12-20', done: 3, total: 5, overdue: true, overdue_days: 3 };
const row = (m: Milestone, canEdit: boolean) => renderToStaticMarkup(createElement('table', null, createElement('tbody', null,
  createElement(MilestoneRow, { m, projectId: 'p1', canEdit, go: noop, reload: noop }))));

// ---------------------------------------------------------------- PM-9
test('PM9-R12 字數以字元計算（與後端相同），顯示成「1,240 / 4,000」', () => {
  expect(GUIDANCE_MAX).toBe(4000);
  expect(charCount('')).toBe(0);
  expect(charCount('測試要能在 BusyBox 上跑'), '5 + 1 + 7 + 1 + 2').toBe(16);
  expect(charCount('😀a'), 'an astral character is one character, as in Python len()').toBe(2);
  expect(draftStatus('x'.repeat(1240), '').counter).toBe('1,240 / 4,000');
});

test('PM9-R12 超過上限不能儲存；內容沒變不能儲存；剛好 4,000 字可以', () => {
  expect(draftStatus('a', 'a')).toMatchObject({ dirty: false, over: false, canSave: false });
  expect(draftStatus('b', 'a')).toMatchObject({ dirty: true, over: false, canSave: true });
  expect(draftStatus('', 'a'), 'clearing the guidance is a change that can be saved').toMatchObject({ dirty: true, canSave: true });
  expect(draftStatus('字'.repeat(4000), '')).toMatchObject({ count: 4000, over: false, canSave: true });
  expect(draftStatus('字'.repeat(4001), '')).toMatchObject({ count: 4001, over: true, dirty: true, canSave: false });
});

test('PM9-R12 超過字數：字數標成超過、有文字提示、儲存按鈕停用', () => {
  const html = editor({ draft: 'x'.repeat(4001) });
  expect(html).toMatch(/data-testid="guidance-count"[^>]*data-over="true"/);
  expect(html).toContain('4,001 / 4,000');
  expect(html).toMatch(/data-testid="guidance-over"/);
  expect(html, 'the limit is said in words, not by colour alone').toContain('超過 4,000 字');
  expect(html).toMatch(/<button[^>]*data-testid="guidance-save"[^>]*disabled=""/);
});

test('PM9-R10 owner：有修改時可以儲存，沒有修改時儲存停用', () => {
  expect(editor({ saved: 'a', draft: 'a' })).toMatch(/<button[^>]*data-testid="guidance-save"[^>]*disabled=""/);
  const dirty = editor({ saved: 'a', draft: 'ab' });
  expect(dirty).toMatch(/<button[^>]*data-testid="guidance-save"/);
  expect(dirty).not.toMatch(/<button[^>]*data-testid="guidance-save"[^>]*disabled/);
  expect(dirty).toMatch(/<textarea[^>]*data-testid="guidance-input"/);
  expect(dirty).toMatch(/data-testid="guidance-count"[^>]*data-over="false"/);
});

test('PM9-R11 非 owner：唯讀內容，沒有文字區也沒有儲存按鈕', () => {
  const html = editor({ canEdit: false, saved: '不要動 vendor/ 目錄', draft: '不要動 vendor/ 目錄' });
  expect(html).toMatch(/data-testid="guidance-readonly"/);
  expect(html).toContain('不要動 vendor/ 目錄');
  expect(html).not.toContain('guidance-save');
  expect(html).not.toContain('<textarea');
  expect(editor({ canEdit: false }), 'no guidance yet: an empty state, not a blank box').toContain('還沒有指引');
});

test('PM9-R10 儲存失敗的訊息：409 說別人剛改過，其餘各有說明', () => {
  expect(saveErrorText(new ApiError(409, 'conflict', 'x'))).toBe('別人剛剛改過，請重新載入後再修改');
  expect(saveErrorText(new ApiError(403, 'forbidden', 'x'))).toContain('只有專案 owner');
  expect(saveErrorText(new ApiError(400, 'bad_request', 'x'))).toContain('4,000');
  expect(saveErrorText(new ApiError(0, 'offline', 'x'))).toContain('無法連線');
});

// ---------------------------------------------------------------- PM-7
test('PM7-R13 健康度標記同時有顏色（class）與文字，原因清單看得到', () => {
  expect(HEALTH_LABEL).toEqual({ on_track: '正常', at_risk: '有風險', off_track: '落後', inactive: '沒有活動' });
  for (const [health, label] of Object.entries(HEALTH_LABEL)) {
    const html = renderToStaticMarkup(createElement(HealthBadge, { health, reasons: [] }));
    expect(html).toMatch(new RegExp(`data-testid="health-badge"[^>]*data-health="${health}"`));
    expect(html).toContain(`health-${health}`);
    expect(html, `${health} is said in words`).toContain(label);
  }
  const off = renderToStaticMarkup(createElement(HealthBadge, { health: 'off_track', reasons: ['2 個任務需處理', '里程碑 v1 已逾期 3 天'] }));
  expect(off).toContain('2 個任務需處理');
  expect(off).toContain('里程碑 v1 已逾期 3 天');
  expect(off, 'reasons are reachable by keyboard focus').toMatch(/tabindex="0"/);
  expect(off).toMatch(/title="2 個任務需處理\n里程碑 v1 已逾期 3 天"/);
});

test('PM7-R9 逾期顯示「逾期 N 天」；沒逾期或沒有日期不顯示', () => {
  expect(overdueText(M)).toBe('逾期 3 天');
  expect(overdueText({ ...M, overdue: false, overdue_days: 0 })).toBe('');
  expect(overdueText({ ...M, target_date: null, overdue: false, overdue_days: 0 })).toBe('');
  expect(progressText(3, 5)).toBe('完成 3／共 5');
  expect(tasksHref('p1', 'm1')).toBe('/tasks?milestone_id=m1&project_id=p1');
});

test('PM7-R9 里程碑列：名稱連到任務頁、日期、逾期、進度；owner／operator 有編輯與刪除', () => {
  const html = row(M, true);
  expect(html).toMatch(/data-testid="milestone-row"[^>]*data-milestone-id="m1"/);
  expect(html).toMatch(/data-overdue="true"/);
  expect(html).toContain('href="/tasks?milestone_id=m1&amp;project_id=p1"');
  expect(html).toContain('2026-12-20');
  expect(html).toContain('逾期 3 天');
  expect(html).toContain('完成 3／共 5');
  expect(html).toMatch(/<progress[^>]*max="5"[^>]*value="3"|<progress[^>]*value="3"[^>]*max="5"/);
  expect(html).toContain('data-testid="milestone-edit"');
  expect(html).toContain('data-testid="milestone-delete"');
  const fine = row({ ...M, target_date: null, overdue: false, overdue_days: 0, done: 0, total: 0 }, true);
  expect(fine).toMatch(/data-overdue="false"/);
  expect(fine).not.toContain('逾期');
  expect(fine, 'no target date is said, not left blank').toContain('未設定');
});

test('PM7-R11 viewer：看得到里程碑，沒有任何編輯按鈕', () => {
  const html = row(M, false);
  expect(html).toContain('v1');
  expect(html).toContain('完成 3／共 5');
  expect(html).not.toContain('milestone-edit');
  expect(html).not.toContain('milestone-delete');
  expect(html).not.toContain('<button');
});

test('PM7-R9 寫入失敗的訊息：同名 409、權限 403', () => {
  expect(milestoneErrorText(new ApiError(409, 'conflict', 'x'))).toContain('同名');
  expect(milestoneErrorText(new ApiError(403, 'forbidden', 'x'))).toContain('沒有權限');
  expect(milestoneErrorText(new ApiError(0, 'offline', 'x'))).toContain('無法連線');
});

test('PM7 第二波用的小元件：NextMilestone 顯示名稱、日期與「3/5」；沒有時顯示破折號', () => {
  const html = renderToStaticMarkup(createElement(NextMilestone, { m: { name: 'v1', target_date: '2026-12-31', done: 3, total: 5 } }));
  expect(html).toMatch(/data-testid="next-milestone"/);
  expect(html).toContain('v1');
  expect(html).toContain('2026-12-31');
  expect(html).toContain('3/5');
  expect(renderToStaticMarkup(createElement(NextMilestone, { m: null }))).toContain('—');
});

// ================================================================ FIX-W8 (docs/dev/reviews/PM-R8.result.md)
// ---------------------------------------------------------------- PM-9
test('PM9-R12 FIX-W8#1 儲存完成時，送出之後才打的字要留著（仍算未儲存），沒再打字才清掉草稿', () => {
  expect(draftAfterSave({ text: 'A', base: 1 }, 'A', 2), 'nothing typed since the save: no draft left').toBeNull();
  expect(draftAfterSave(null, 'A', 2)).toBeNull();
  expect(draftAfterSave({ text: 'AB', base: 1 }, 'A', 2), 'typed while saving: kept, now based on the revision just saved')
    .toEqual({ text: 'AB', base: 2 });
  expect(draftStatus('AB', 'A').dirty, 'and it still counts as unsaved (leave prompt, 儲存 enabled)').toBe(true);
});

test('PM9-R10 FIX-W8#2 草稿綁定開始編輯時的版本：之後載入更新的版本，也不會改用新版本當基準', () => {
  const first = editDraft(null, 'x', 1);
  expect(first, 'the first keystroke binds the draft to the revision on screen').toEqual({ text: 'x', base: 1 });
  expect(editDraft(first, 'xy', 2), 'revision 2 arrived meanwhile: the draft is still an edit of revision 1 (the save is refused 409)')
    .toEqual({ text: 'xy', base: 1 });
});

test('PM9-R10 FIX-W8#2 重新載入最新版本的期間，文字區鎖住、不能儲存', () => {
  const html = editor({ saved: 'a', draft: 'ab', locked: true } as Partial<EditorProps>);
  expect(html).toMatch(/<textarea[^>]*data-testid="guidance-input"[^>]*readOnly=""/i);
  expect(html).toMatch(/<button[^>]*data-testid="guidance-save"[^>]*disabled=""/);
  expect(editor({ saved: 'a', draft: 'ab' }), 'not locked otherwise').not.toMatch(/<textarea[^>]*readOnly/i);
});

/** A window with a session history, enough for the leave guard: pushState truncates the forward entries as a browser does, and
 *  back()/go() answer with a later `popstate`. `router` plays App.tsx: it is registered AFTER the guard (a module is loaded before
 *  any effect runs) and records every address it is told about. */
function fakeWindow(entries: string[], at: number, opts: { answer: boolean; navigationApi?: boolean }) {
  const target = new EventTarget();
  const stack = [...entries];
  let i = at;
  const log: string[] = [];
  const asked: string[] = [];
  const win = {
    addEventListener: (type: string, fn: (e: Event) => void, capture?: boolean) => target.addEventListener(type, fn, capture),
    confirm: (text: string) => { asked.push(text); return opts.answer; },
    location: { get pathname() { return stack[i].split('?')[0]; }, get search() { return stack[i].includes('?') ? `?${stack[i].split('?')[1]}` : ''; } },
    history: {
      pushState(_data: unknown, _unused: string, url: string) { stack.splice(i + 1); stack.push(url); i += 1; log.push(`push ${url}`); },
      back() { this.go(-1); },
      go(delta: number) { log.push(`go ${delta}`); queueMicrotask(() => { i += delta; target.dispatchEvent(new Event('popstate')); }); },
    },
    navigation: opts.navigationApi === false ? undefined : { get currentEntry() { return { index: i }; } },
  };
  const guard = createLeaveGuard(win);
  const router: string[] = [];
  for (const type of ['popstate', NAV_EVENT]) target.addEventListener(type, () => router.push(win.location.pathname));
  const settle = () => new Promise((r) => setTimeout(r, 0));
  return { win, guard, router, log, asked, stack, settle,
    go: (p: string) => { win.history.pushState(null, '', p); target.dispatchEvent(new Event(NAV_EVENT)); },
    traverse: async (delta: number) => { i += delta; target.dispatchEvent(new Event('popstate')); await settle(); } };
}
const P_GUIDE = '/projects/p1/guidance';
const P_MILES = '/projects/p1/milestones';
const P_SPECS = '/projects/p1/specs';

test('PM9-R12 FIX-W8 站內離開按取消：路由完全不會收到別頁的網址（輸入才不會因為換頁而不見），網址回到本頁', async () => {
  const w = fakeWindow([P_MILES, P_GUIDE], 1, { answer: false });
  w.guard.arm();
  w.go(P_MILES);
  await w.settle();
  expect(w.asked, 'asked once').toHaveLength(1);
  expect(w.asked[0]).toContain('尚未儲存');
  expect(w.router.filter((p) => p !== P_GUIDE), 'the router never saw the other page').toEqual([]);
  expect(w.win.location.pathname).toBe(P_GUIDE);
});

test('PM9-R12 FIX-W8 沒有未儲存修改（未啟用）或按確定：照常離開', async () => {
  const idle = fakeWindow([P_MILES, P_GUIDE], 1, { answer: false });
  idle.go(P_MILES);
  await idle.settle();
  expect(idle.asked, 'not armed: no prompt').toHaveLength(0);
  expect(idle.router).toEqual([P_MILES]);

  const yes = fakeWindow([P_MILES, P_GUIDE], 1, { answer: true });
  yes.guard.arm();
  yes.go(P_MILES);
  await yes.settle();
  expect(yes.asked).toHaveLength(1);
  expect(yes.router, 'confirmed: the router navigates').toEqual([P_MILES]);
  expect(yes.win.location.pathname).toBe(P_MILES);

  const off = fakeWindow([P_MILES, P_GUIDE], 1, { answer: false });
  off.guard.arm();
  off.guard.disarm();
  off.go(P_MILES);
  expect(off.asked, 'disarmed after saving: no prompt').toHaveLength(0);
});

test('PM9-R12 FIX-W8#5 上一頁按取消：留在本頁，而且原本的下一頁紀錄還在（不用 pushState 蓋掉）', async () => {
  const w = fakeWindow([P_MILES, P_GUIDE, P_SPECS], 1, { answer: false });
  w.guard.arm();
  await w.traverse(-1); // the back button: the address is already 里程碑 when popstate fires
  expect(w.asked).toHaveLength(1);
  expect(w.router.filter((p) => p !== P_GUIDE), 'the router never saw 里程碑').toEqual([]);
  expect(w.win.location.pathname, 'back on this page').toBe(P_GUIDE);
  expect(w.log, 'returned by moving in the history, not by adding an entry').toEqual(['go 1']);
  expect(w.stack, 'the forward entry (規格) is still there').toEqual([P_MILES, P_GUIDE, P_SPECS]);
  expect(w.asked, 'coming back to this page does not ask again').toHaveLength(1);

  await w.traverse(1); // forward, also refused: go back by one
  expect(w.asked).toHaveLength(2);
  expect(w.log).toEqual(['go 1', 'go -1']);
  expect(w.win.location.pathname).toBe(P_GUIDE);
  expect(w.stack).toEqual([P_MILES, P_GUIDE, P_SPECS]);
});

test('PM9-R12 FIX-W8#5 瀏覽器沒有 Navigation API 時退回原本的做法（把本頁的網址放回去）', async () => {
  const w = fakeWindow([P_MILES, `${P_GUIDE}?x=1`, P_SPECS], 1, { answer: false, navigationApi: false });
  w.guard.arm();
  await w.traverse(-1);
  expect(w.log).toEqual([`push ${P_GUIDE}?x=1`]);
  expect(w.win.location.pathname).toBe(P_GUIDE);
  expect(w.router.filter((p) => p !== P_GUIDE)).toEqual([]);
});

// ---------------------------------------------------------------- PM-7
type EditRowProps = { m: Milestone; name: string; date: string; busy: boolean; err: string | null; onName: (v: string) => void;
  onDate: (v: string) => void; onSave: () => void; onCancel: () => void };
const editRow = (over: Partial<EditRowProps>) => renderToStaticMarkup(createElement('table', null, createElement('tbody', null,
  createElement(MilestoneEditRow, { m: M, name: M.name, date: M.target_date ?? '', busy: false, err: null, onName: noop, onDate: noop,
    onSave: noop, onCancel: noop, ...over }))));
const smile = (n: number) => '😀'.repeat(n);

test('PM7-R9 FIX-W8#4 只送出真的改過的欄位：只改日期不會把舊名稱送回去；清空日期明確送 null', () => {
  const opened = { name: 'v1', target_date: '2026-12-20' };
  expect(milestonePatch(opened, 'v1', '2026-12-25'), 'only the date changed: the name is left out').toEqual({ target_date: '2026-12-25' });
  expect(milestonePatch(opened, ' Beta ', '2026-12-20'), 'only the name changed (trimmed)').toEqual({ name: 'Beta' });
  expect(milestonePatch(opened, 'v1', ''), 'the date was cleared: an explicit null').toEqual({ target_date: null });
  expect(milestonePatch({ name: 'v1', target_date: null }, 'v1', ''), 'nothing changed: nothing to send').toEqual({});
  expect(milestonePatch(opened, 'v2', '2027-01-01')).toEqual({ name: 'v2', target_date: '2027-01-01' });
});

test('PM7-R9 FIX-W8#7 名稱上限用字元數（與後端相同）：80 個表情符號可以，81 個不行；沒有原生 maxlength', () => {
  expect(NAME_MAX).toBe(80);
  expect(nameProblem(smile(80)), '80 astral characters are 80 characters, as in Python len()').toBeNull();
  expect(nameProblem(smile(81))).toContain('80');
  expect(nameProblem('字'.repeat(80))).toBeNull();
  expect(nameProblem('字'.repeat(81))).toContain('81');
  expect(nameProblem('   '), 'blank after trimming').toContain('請填寫名稱');
  expect(nameProblem(`  ${smile(80)}  `), 'the Engine strips before counting').toBeNull();
  const ok = editRow({ name: smile(80) });
  expect(ok, 'maxlength counts UTF-16 units and would stop at 40 emoji').not.toMatch(/maxlength/i);
  expect(ok).not.toMatch(/<button[^>]*data-testid="milestone-edit-save"[^>]*disabled/);
  const over = editRow({ name: smile(81) });
  expect(over).toMatch(/data-testid="milestone-error"/);
  expect(over, 'said in words').toContain('名稱最多 80 個字');
  expect(over).toMatch(/<button[^>]*data-testid="milestone-edit-save"[^>]*disabled=""/);
  const add = renderToStaticMarkup(createElement(AddMilestone, { projectId: 'p1', reload: noop }));
  expect(add).toContain('data-testid="milestone-add-name"');
  expect(add).not.toMatch(/maxlength/i);
});

test('PM7-R9 FIX-W8#1 儲存送出後、回應回來前：輸入鎖住、不能取消，回應才不會蓋掉之後打的字', () => {
  const idle = editRow({});
  expect(idle).not.toMatch(/readOnly/i);
  expect(idle).not.toMatch(/<button[^>]*data-testid="milestone-edit-cancel"[^>]*disabled/);
  const busy = editRow({ busy: true });
  expect(busy).toMatch(/<input[^>]*data-testid="milestone-edit-name"[^>]*readOnly=""/i);
  expect(busy).toMatch(/<input[^>]*data-testid="milestone-edit-date"[^>]*readOnly=""/i);
  expect(busy).toMatch(/<button[^>]*data-testid="milestone-edit-save"[^>]*disabled=""/);
  expect(busy).toMatch(/<button[^>]*data-testid="milestone-edit-cancel"[^>]*disabled=""/);
  const note = (busyNote: boolean) => renderToStaticMarkup(createElement(StatusNoteForm, { text: '等客戶回覆', busy: busyNote, err: null,
    onText: noop, onSave: noop, onCancel: noop }));
  expect(note(false)).not.toMatch(/readOnly/i);
  expect(note(true)).toMatch(/<textarea[^>]*data-testid="status-note-input"[^>]*readOnly=""/i);
  expect(note(true)).toMatch(/<button[^>]*data-testid="status-note-cancel"[^>]*disabled=""/);
});

test('PM7-R11 FIX-W8#3 權限消失時，已開啟的編輯或刪除確認要回到唯讀', () => {
  expect(rowMode('edit', true)).toBe('edit');
  expect(rowMode('delete', true)).toBe('delete');
  expect(rowMode('edit', false), 'downgraded to viewer while editing').toBe('view');
  expect(rowMode('delete', false)).toBe('view');
  expect(rowMode('view', false)).toBe('view');
});

test('PM7-R9 編輯列：名稱與日期帶入目前輸入的值（受控輸入，資料更新重畫時不會被換掉）', () => {
  const html = editRow({ name: '打到一半', date: '2027-02-03' });
  expect(html).toMatch(/data-testid="milestone-row"[^>]*data-mode="edit"/);
  expect(html).toMatch(/<input[^>]*data-testid="milestone-edit-name"[^>]*value="打到一半"/);
  expect(html).toMatch(/<input[^>]*data-testid="milestone-edit-date"[^>]*value="2027-02-03"/);
  expect(html).toContain('完成 3／共 5');
});
