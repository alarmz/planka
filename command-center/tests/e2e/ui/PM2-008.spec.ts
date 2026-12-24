// PM2-008 任務頁：自動更新把任務移到另一組時，鍵盤焦點留在同一個任務上 (PM-2 R10, R12; README UX 規則 5、7; review PM-R5 #3 →
// FIX-W5; extension case, not in the frozen catalog: dev regression).
// Given 一個專案有 30 個草稿任務，任務頁用預設的「依狀態分組」，頁面已往下捲，鍵盤焦點在其中一列
// When 另一個人（API）把焦點所在的任務送出核准：它從「草稿」組移到「待核准」組；
//      之後焦點移到搜尋框，再有另一個任務換組
// Then 10 秒內該列出現在「待核准」組，焦點仍在這個任務的列上、捲動位置不變，接著按 K／J 與 Enter 照常運作；
//      焦點已經在工具列時，清單更新不會把焦點搶回清單
import { test, expect, checkpoint } from '../support/fixtures';
import { draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { command } from '../support/s2';
import type { Page } from '@playwright/test';

const row = (page: Page, id: string) => page.locator(`[data-testid=task-row][data-task-id="${id}"]`);
const focused = (page: Page) => page.evaluate(() => ({ testid: document.activeElement?.getAttribute('data-testid') ?? null,
  taskId: document.activeElement?.getAttribute('data-task-id') ?? null }));
const groupOf = (page: Page, id: string) => row(page, id).evaluate((el) => el.closest('tbody')?.querySelector('[data-testid=task-group]')?.getAttribute('data-group-key') ?? null);
const rowIds = (page: Page) => page.getByTestId('task-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-task-id')!));

test('PM2-008 | 任務頁：自動更新換組後焦點留在同一個任務', {
  annotation: [{ type: 'case_id', description: 'PM2-008' }, { type: 'requirement_id', description: 'PM2-R10' },
    { type: 'requirement_id', description: 'PM2-R12' }],
}, async ({ page, request }, info) => {
  test.setTimeout(300_000);
  const label = `PM2-008-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const created: string[] = [];
  for (let i = 1; i <= 30; i++) created.push((await draftTask(op, seeded.projectId, `${label} 任務 ${String(i).padStart(2, '0')}`)).id);

  await webLogin(page, 'operator');
  await page.setViewportSize({ width: 1440, height: 600 });
  await page.goto(`${engineUrl()}/tasks?project_id=${seeded.projectId}`); // default grouping: by state
  await expect(page.getByTestId('tasks-list')).toHaveAttribute('data-group', 'state');
  await expect(page.getByTestId('task-row')).toHaveCount(30);

  // focus a row in the middle of the list with the keyboard, page scrolled
  const order = await rowIds(page);
  const target = order[15];
  await row(page, order[14]).focus();
  await page.keyboard.press('j');
  expect((await focused(page)).taskId, 'precondition: the keyboard focus is on the target row').toBe(target);
  expect(await groupOf(page, target)).toBe('DRAFT');
  await page.waitForTimeout(300);
  const before = await page.evaluate(() => window.scrollY);
  expect(before, 'precondition: the page is scrolled').toBeGreaterThan(0);

  // someone else submits that task: DRAFT → WAIT_APPROVAL, another group of the list
  expect((await command(op, target, 'submit')).status).toBe(200);
  await expect(row(page, target)).toHaveAttribute('data-state', 'WAIT_APPROVAL', { timeout: 10_000 });
  expect(await groupOf(page, target), 'the row moved to the other group').toBe('WAIT_APPROVAL');
  expect(await focused(page), 'the focus is still on this task').toEqual({ testid: 'task-row', taskId: target });
  expect(await page.evaluate(() => window.scrollY), 'restoring the focus does not scroll the page').toBe(before);
  await checkpoint(page, info, '01-focus-kept');

  // the keyboard goes on from the row's new place
  const after = await rowIds(page);
  const at = after.indexOf(target);
  expect(at, 'the target is not the first row (草稿 comes before 待核准)').toBeGreaterThan(0);
  await page.keyboard.press('k');
  expect((await focused(page)).taskId, 'K moves to the row above its new place').toBe(after[at - 1]);
  await page.keyboard.press('j');
  expect((await focused(page)).taskId).toBe(target);

  // focus in the toolbar: a refresh that moves another row must not pull the focus into the list
  const other = order[3];
  await row(page, other).focus();
  await page.getByTestId('tasks-search').focus();
  expect((await focused(page)).testid).toBe('tasks-search');
  expect((await command(op, other, 'submit')).status).toBe(200);
  await expect(row(page, other)).toHaveAttribute('data-state', 'WAIT_APPROVAL', { timeout: 10_000 });
  expect((await focused(page)).testid, 'the user had moved to the search box: the focus stays there').toBe('tasks-search');

  // Enter still opens the focused task
  await row(page, target).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`${engineUrl()}/tasks/${target}`);
  await expect(page.getByTestId('task-head')).toBeVisible();
});
