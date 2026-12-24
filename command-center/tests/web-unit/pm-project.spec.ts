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
import { charCount, draftStatus, GuidanceEditor, GUIDANCE_MAX, saveErrorText } from '../../web/src/guidance';
// @ts-ignore TS6142
import { HEALTH_LABEL, HealthBadge, MilestoneRow, milestoneErrorText, NextMilestone, overdueText, progressText, tasksHref } from '../../web/src/milestones';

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
