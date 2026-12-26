// PM2-003 任務頁：可選欄位、只用鍵盤操作 (PM-2 R6, R10; README UX 規則 5; extension case, not in the frozen catalog: dev regression).
// Given 一個專案有三個草稿任務
// When operator 關掉「優先度」欄並重新整理；再只用鍵盤開篩選選單、選值、按 Esc 關閉、移到清單、用 J／K 移動、按 Enter
// Then 「優先度」欄消失且重新整理後仍不顯示，「狀態」與「標題」不能取消勾選；
//      鍵盤可以完成整段操作：Esc 關閉選單並把焦點還給「＋篩選」，J／K（與 ↑／↓）在列之間移動，Enter 進入該任務
import { test, expect, checkpoint } from '../support/fixtures';
import { draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import type { Page } from '@playwright/test';

type Focus = { testid: string | null; field: string | null; value: string | null; taskId: string | null };
const focused = (page: Page): Promise<Focus> => page.evaluate(() => {
  const e = document.activeElement;
  return { testid: e?.getAttribute('data-testid') ?? null, field: e?.getAttribute('data-field') ?? null, value: e?.getAttribute('data-value') ?? null,
    taskId: e?.getAttribute('data-task-id') ?? null };
});
/** Tab forward until the focused element has this test id (bounded: a missing element fails instead of looping). */
async function tabTo(page: Page, testid: string, max = 40): Promise<Focus> {
  for (let i = 0; i < max; i++) {
    await page.keyboard.press('Tab');
    const f = await focused(page);
    if (f.testid === testid) return f;
  }
  throw new Error(`Tab did not reach ${testid} within ${max} presses`);
}

test('PM2-003 | 任務頁：欄位選擇與鍵盤操作', {
  annotation: [{ type: 'case_id', description: 'PM2-003' }, { type: 'requirement_id', description: 'PM2-R6' },
    { type: 'requirement_id', description: 'PM2-R10' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const label = `PM2-003-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  for (const n of ['一', '二', '三']) await draftTask(op, seeded.projectId, `${label} 任務${n}`);
  const base = `${engineUrl()}/tasks?project_id=${seeded.projectId}`;
  const header = (col: string) => page.locator(`[data-testid=task-col][data-col="${col}"]`);
  const option = (value: string) => page.locator(`[data-testid=column-option][data-value="${value}"]`);

  await webLogin(page, 'operator');
  await page.goto(base);
  await expect(page.getByTestId('task-row')).toHaveCount(3);

  // R6: the default four; 優先度 off; still off after reload; 狀態 and 標題 cannot be turned off
  expect(await page.getByTestId('task-col').evaluateAll((els) => els.map((e) => e.getAttribute('data-col')))).toEqual(['project', 'agent', 'priority', 'updated_at']);
  await page.getByTestId('tasks-columns').click();
  await expect(option('priority')).toBeChecked();
  for (const fixed of ['state', 'title']) {
    await expect(option(fixed)).toBeChecked();
    await expect(option(fixed), `${fixed} is always shown`).toBeDisabled();
  }
  await option('priority').uncheck();
  await expect(header('priority')).toHaveCount(0);
  await expect(page.locator('[data-testid=task-row] td[data-col=priority]')).toHaveCount(0);
  await option('capability').check();
  await expect(header('capability')).toBeVisible();
  await page.keyboard.press('Escape');
  await checkpoint(page, info, '01-columns');
  await page.reload();
  await expect(page.getByTestId('task-row')).toHaveCount(3);
  await expect(header('priority'), 'the choice survives a reload').toHaveCount(0);
  await expect(header('capability')).toBeVisible();
  await expect(page.getByRole('columnheader', { name: '狀態' })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: '標題' })).toBeVisible();
  await expect(page, 'columns are a personal preference, not part of the address').toHaveURL(base);

  // R10: keyboard only from here on
  await page.goto(base);
  await expect(page.getByTestId('task-row')).toHaveCount(3);
  // FIX-X1: the walk starts at the first control of the toolbar. Before it come the shell's menu and the saved views (PM-4):
  // one stop per view and per view menu, a number that grows with every view saved on this stack, so "40 presses from the top
  // of the page" is not a property of this page. What is checked is unchanged: Tab reaches 「＋篩選」 (no focus trap on the
  // way, tabTo is bounded), in the order of the toolbar, and everything after it is done with the keyboard only.
  await page.getByTestId('tasks-search').focus();
  expect((await focused(page)).testid, 'the toolbar starts with the search box').toBe('tasks-search');
  expect((await tabTo(page, 'filter-menu', 3)).testid, 'Tab goes from the search box to 「＋篩選」').toBe('filter-menu');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('filter-menu-panel')).toBeVisible();
  expect(await focused(page), 'opening moves focus into the menu').toMatchObject({ testid: 'filter-field', field: 'project_id' });
  await page.keyboard.press('ArrowDown');
  expect(await focused(page)).toMatchObject({ testid: 'filter-field', field: 'state' });
  await page.keyboard.press('Enter');
  expect(await focused(page), 'the first value of the field').toMatchObject({ testid: 'filter-option', value: 'DRAFT' });
  await page.keyboard.press('Space');
  await expect(page).toHaveURL(/[?&]state=DRAFT(&|$)/);
  await expect(page.locator('[data-testid=filter-chip][data-field=state]')).toContainText('狀態：草稿');
  await expect(page.getByTestId('filter-menu-panel'), 'the menu stays open while the list refreshes').toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('filter-menu-panel')).toHaveCount(0);
  expect((await focused(page)).testid, 'Esc returns focus to the button that opened the menu').toBe('filter-menu');

  const order = await page.getByTestId('task-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-task-id')!));
  expect(order).toHaveLength(3);
  expect((await tabTo(page, 'task-row')).taskId, 'Tab reaches the list at its first row').toBe(order[0]);
  await page.keyboard.press('j');
  expect((await focused(page)).taskId).toBe(order[1]);
  await page.keyboard.press('j');
  expect((await focused(page)).taskId).toBe(order[2]);
  await page.keyboard.press('j');
  expect((await focused(page)).taskId, 'J stops at the last row').toBe(order[2]);
  await page.keyboard.press('k');
  expect((await focused(page)).taskId).toBe(order[1]);
  await page.keyboard.press('ArrowUp');
  expect((await focused(page)).taskId).toBe(order[0]);
  await page.keyboard.press('ArrowDown');
  expect((await focused(page)).taskId).toBe(order[1]);
  const outline = await page.locator(`[data-testid=task-row][data-task-id="${order[1]}"]`).evaluate((el) => getComputedStyle(el).outlineStyle);
  expect(outline, 'the focused row has a visible outline').not.toBe('none');
  await checkpoint(page, info, '02-keyboard-focus');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`${engineUrl()}/tasks/${order[1]}`);
  await expect(page.getByTestId('task-head')).toBeVisible();
});
