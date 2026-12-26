// PM4-002 內建的五個 view (PM-4 R2; extension case, not in the frozen catalog: dev regression).
// Given 一個專案有一個草稿任務與一個已核准、等待放行（HOLD）的任務；operator 在任務頁
// When 依序點左側「內建」的五個 view，並打開它們的「⋯」選單
// Then 五個 view 都在（進行中、需要處理、等待放行、等待合併、最近完成）；每一個的網址與畫面上的任務狀態都符合工作單的表
//      （等待放行看得到 HOLD 的任務、看不到草稿任務）；選單只有「複製連結」，沒有重新命名與刪除
import { test, expect, checkpoint } from '../support/fixtures';
import { approvedTask, draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import type { Page } from '@playwright/test';

const BUILTIN: { id: string; name: string; states: string[] }[] = [
  { id: 'builtin-active', name: '進行中', states: ['LEASED', 'RUNNING', 'REVIEW_QUEUED', 'REVIEWING', 'VALIDATION_QUEUED', 'VALIDATING', 'MERGE_PENDING'] },
  { id: 'builtin-attention', name: '需要處理', states: ['NEEDS_ATTENTION', 'FAILED'] },
  { id: 'builtin-hold', name: '等待放行', states: ['HOLD'] },
  { id: 'builtin-merge', name: '等待合併', states: ['MERGE_PENDING'] },
  { id: 'builtin-done', name: '最近完成', states: ['DONE'] },
];
const item = (page: Page, id: string) => page.locator(`[data-testid="view-item"][data-view-id="${id}"]`);
const row = (page: Page, taskId: string) => page.locator(`[data-testid="task-row"][data-task-id="${taskId}"]`);

test('PM4-002 | 內建的五個 view 都在、結果符合定義，而且不能改名或刪除', {
  annotation: [{ type: 'case_id', description: 'PM4-002' }, { type: 'requirement_id', description: 'PM4-R2' }],
}, async ({ page, request }, info) => {
  test.setTimeout(240_000);
  const label = `PM4-002-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const draft = await draftTask(op, seeded.projectId, `${label} 草稿`);
  const hold = await approvedTask(op, seeded.projectId, `${label} 等待放行`);

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/tasks`);
  const builtin = page.locator('[data-testid="view-section"][data-section="builtin"] [data-testid="view-item"]');
  await expect(builtin).toHaveCount(5);
  expect(await builtin.evaluateAll((els) => els.map((e) => e.getAttribute('data-view-id')))).toEqual(BUILTIN.map((b) => b.id));
  for (const b of BUILTIN) await expect(item(page, b.id).getByTestId('view-link')).toContainText(b.name);
  await checkpoint(page, info, '01-builtin-list');

  for (const b of BUILTIN) {
    await item(page, b.id).getByTestId('view-link').click();
    await expect(item(page, b.id), `${b.name} is the current view`).toHaveAttribute('data-active', 'true');
    const p = new URL(page.url()).searchParams;
    expect(p.get('view')).toBe(b.id);
    expect(p.getAll('state').sort(), `${b.name}: states in the address`).toEqual([...b.states].sort());
    if (b.id === 'builtin-done') expect(p.get('sort'), '最近完成: newest update first is the default sort').toBeNull();
    await expect(page.getByTestId('view-modified'), `${b.name} as defined is not 已修改`).toHaveCount(0);
    // the list has settled on this view's conditions (the total is not shown while the previous view's rows are still up)
    await expect(page.getByTestId('tasks-total')).toBeVisible();
    const shown = await page.getByTestId('task-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-state') ?? ''));
    for (const s of shown) expect(b.states, `${b.name} shows only its states, got ${s}`).toContain(s);
    await expect(row(page, draft.id), `${b.name} never shows a draft`).toHaveCount(0);
    if (b.id === 'builtin-hold') await expect(row(page, hold.id), 'the approved, not yet released task').toBeVisible();
    else await expect(row(page, hold.id)).toHaveCount(0);

    // 選單：只有複製連結
    await item(page, b.id).getByTestId('view-menu').click();
    await expect(page.getByTestId('view-copy-link')).toBeVisible();
    await expect(page.getByTestId('view-rename'), `${b.name} cannot be renamed`).toHaveCount(0);
    await expect(page.getByTestId('view-delete'), `${b.name} cannot be deleted`).toHaveCount(0);
    if (b.id === 'builtin-hold') await checkpoint(page, info, '02-hold-menu');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('view-menu-panel')).toHaveCount(0);
  }
});
