// PM8-010 指令選單：來源晚到或失敗時不誤報「找不到」、可重試；晚到的結果不會換掉手動選的項目；同名專案不被截掉
// (PM-8 R1, R2, R6; FIX-X4 / PM-RX4 #3 #5 #6; extension case, not in the frozen catalog: dev regression).
// Given operator 有權限的專案裡有兩個標題含同一個標記的任務；測試攔截 /views、/tasks、/projects 來延後或注入失敗
// When (a) /views 還沒回來時搜尋一個什麼都不符合的字；(b) 任務搜尋失敗後按重試、換字；(c) 專案清單還沒回來時用 ↓ 選第二個任務，
//      之後專案回來插在任務前面，再按 Enter；(d) 專案清單裡有「北區」與五個名稱更長、建立得更晚的「北區一…五」，搜尋「北區」
// Then (a) 只顯示「搜尋中…」，/views 回來後才顯示「找不到符合的項目」；(b) 顯示「無法載入任務」與重試、不顯示「找不到」，重試後出現任務，
//      換字後舊錯誤消失；(c) 選取仍是第二個任務，Enter 到它的任務頁；(d) 六個專案都在，「北區」排第一且有子頁
import { test, expect, checkpoint } from '../support/fixtures';
import { draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import type { Page, Route } from '@playwright/test';

const fail = (route: Route) => route.fulfill({ status: 503, contentType: 'application/json',
  body: JSON.stringify({ code: 'unavailable', message: 'test: injected failure' }) });
const isPath = (path: string) => (url: URL) => url.pathname === `/api/v1${path}`;
/** A gate: requests wait until `open()` is called. */
const gate = () => {
  let open = () => {};
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open: () => open() };
};
const openPalette = async (page: Page) => {
  await page.keyboard.press('Control+k');
  await expect(page.getByTestId('palette-input')).toBeFocused();
};

test('PM8-010 | 指令選單：來源延遲、失敗、重試與選取', {
  annotation: [{ type: 'case_id', description: 'PM8-010' }, { type: 'requirement_id', description: 'PM8-R1' },
    { type: 'requirement_id', description: 'PM8-R2' }, { type: 'requirement_id', description: 'PM8-R6' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(240_000);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 503/, 'the test answers some reads with 503 on purpose');
  const label = `PM8-010-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  await draftTask(op, seeded.projectId, `${label} 甲任務`);
  await draftTask(op, seeded.projectId, `${label} 乙任務`);

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/`);
  const items = page.getByTestId('palette-item');
  const input = page.getByTestId('palette-input');
  const empty = page.getByTestId('palette-empty');
  const error = page.getByTestId('palette-error');

  // (a) a late /views: still searching, never 「找不到」 before every source answered
  const views = gate();
  await page.route(isPath('/views'), async (route) => { await views.opened; await route.continue(); });
  await openPalette(page);
  await input.fill(`${label}-沒有這個字`);
  await expect(page.getByTestId('palette-loading')).toBeVisible();
  await page.waitForTimeout(800); // well past the 200 ms debounce and the task search
  await expect(empty, '/views has not answered: no 「找不到」 yet').toHaveCount(0);
  views.open();
  await expect(empty).toHaveText('找不到符合的項目');
  await expect(page.getByTestId('palette-loading')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.unroute(isPath('/views'));

  // (b) the task search fails: an error with 重試 (not 「找不到」); 重試 recovers; a new text clears an old failure
  let failing = true;
  await page.route(isPath('/tasks'), (route) => (failing ? fail(route) : route.continue()));
  await openPalette(page);
  await input.fill(`${label} 甲`);
  await expect(error).toContainText('無法載入任務');
  await expect(error).toHaveAttribute('data-failed', 'tasks');
  await expect(empty).toHaveCount(0);
  await checkpoint(page, info, '01-task-search-failed');
  failing = false;
  await page.getByTestId('palette-retry').click();
  await expect(items.filter({ hasText: `${label} 甲任務` })).toHaveAttribute('data-kind', 'task');
  await expect(error).toHaveCount(0);
  failing = true;
  await input.fill(`${label} 乙`);
  await expect(error).toContainText('無法載入任務');
  failing = false;
  await input.fill(`${label} 甲任`);
  await expect(items.filter({ hasText: `${label} 甲任務` })).toBeVisible();
  await expect(error, 'a new text does not keep the earlier failure').toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.unroute(isPath('/tasks'));

  // (c) projects answer late and land above the tasks: the item chosen with ↓ stays chosen, and Enter goes to it
  const projects = gate();
  await page.route(isPath('/projects'), async (route) => { await projects.opened; await route.continue(); });
  await openPalette(page);
  await input.fill(label);
  const tasks = page.locator('[data-testid="palette-item"][data-kind="task"]');
  await expect(tasks).toHaveCount(2);
  await expect(page.locator('[data-testid="palette-item"][data-kind="project"]')).toHaveCount(0);
  await expect(items.first()).toHaveAttribute('data-kind', 'task');
  await page.keyboard.press('ArrowDown');
  const chosen = tasks.nth(1);
  await expect(chosen).toHaveAttribute('aria-selected', 'true');
  const chosenHref = await chosen.getAttribute('data-href');
  projects.open();
  await expect(page.locator(`[data-testid="palette-item"][data-kind="project"][data-project-id="${seeded.projectId}"]`)).toBeVisible();
  await expect(page.locator('[data-testid="palette-item"][aria-selected="true"]'), 'the same task is still chosen')
    .toHaveAttribute('data-href', chosenHref!);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`${chosenHref}$`));
  await page.unroute(isPath('/projects'));

  // (d) the exact name is not cut off by five longer, newer names
  const fake = [5, 4, 3, 2, 1].map((n) => ({ id: `00000000-0000-4000-8000-00000000000${n}`, name: `${label}北區${'一二三四五'[n - 1]}` }))
    .concat([{ id: '00000000-0000-4000-8000-000000000000', name: `${label}北區` }]);
  await page.route(isPath('/projects'), (route) => route.fulfill({ status: 200, contentType: 'application/json',
    body: JSON.stringify({ items: fake.map((p) => ({ ...p, role: 'operator' })), next_cursor: null }) }));
  await openPalette(page);
  await input.fill(`${label}北區`);
  const heads = page.locator('[data-testid="palette-item"][data-kind="project"] .palette-label');
  await expect(heads).toHaveCount(6);
  await expect(heads.first()).toHaveText(`${label}北區`);
  await expect(page.locator('[data-testid="palette-item"][data-kind="tab"][data-project-id="00000000-0000-4000-8000-000000000000"]'))
    .toHaveCount(5);
  await checkpoint(page, info, '02-exact-name-first');
});
