// PM4-011 檢視清單讀取失敗時 (PM-4 R9; README UX 規則 1、7; reviews PM-RX2 #4 and #6 → FIX-X2; extension case, not in the
// frozen catalog: dev regression).
// Given operator 在任務頁，檢視清單已經載入；他有一個自己的 view
// When (a) GET /views 開始一直回 500（測試攔截）；之後恢復
//      (b) 這個 view 被刪除後，GET /views 又開始失敗，此時頁面換到這個 view 帶條件的網址（view=<id>&state=DONE）；之後恢復
// Then (a) 5 秒左右出現共用的「載入失敗」警告，清單保留原本的項目；恢復後警告消失
//      (b) 讀取失敗期間不說「已不存在」（還不能確定），而是說明無法確認並可重試，畫面照網址的條件；
//          恢復後（不必重新整理）顯示「這個檢視已不存在」並回到 /tasks
import { test, expect, checkpoint } from '../support/fixtures';
import { brief, draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import type { Page, Route } from '@playwright/test';

type View = { id: string; name: string };
const VIEWS_API = (url: URL) => url.pathname.endsWith('/api/v1/views');
const item = (page: Page, id: string) => page.locator(`[data-testid="view-item"][data-view-id="${id}"]`);

test('PM4-011 | 檢視清單讀取失敗：有警告、保留舊資料；恢復後才判定 view 已不存在', {
  annotation: [{ type: 'case_id', description: 'PM4-011' }, { type: 'requirement_id', description: 'PM4-R9' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(240_000);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 500/, 'the test answers GET /views with 500 on purpose');
  const label = `PM4-011-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  await draftTask(op, seeded.projectId, `${label} 任務`);
  const made = await op.post<View>('/views', { name: label, query: 'state=DONE' });
  expect(made.status, `create view: HTTP ${made.status} ${brief(made.body)}`).toBe(201);
  const id = made.body.id;

  let failing = false;
  let reads = 0;
  await page.route(VIEWS_API, (route: Route) => {
    if (route.request().method() !== 'GET') return route.continue();
    reads += 1;
    return failing ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'internal', message: 'test: injected failure' }) })
      : route.continue();
  });
  try {
    await webLogin(page, 'operator');
    await page.goto(`${engineUrl()}/tasks`);
    await expect(item(page, id)).toBeVisible();
    await expect(page.getByTestId('error-banner')).toHaveCount(0);

    // (a) 更新失敗：警告、保留舊資料；5 秒一次
    const before = reads;
    failing = true;
    await expect(page.getByTestId('error-banner'), 'a failed refresh is said, within one refresh interval').toBeVisible({ timeout: 12_000 });
    await expect(item(page, id), 'the list read before stays').toBeVisible();
    await expect(page.getByTestId('views-error'), 'not the first-load error: there is a list').toHaveCount(0);
    await expect.poll(() => reads - before, { timeout: 15_000, message: 'the list is refreshed every 5 s, not every 30 s' }).toBeGreaterThanOrEqual(2);
    await checkpoint(page, info, '01-refresh-failed');
    failing = false;
    await expect(page.getByTestId('error-banner'), 'the warning goes when a refresh succeeds').toHaveCount(0, { timeout: 12_000 });
    await expect(item(page, id)).toBeVisible();

    // (b) view 已刪除，但確認用的讀取失敗
    const gone = await op.call('DELETE', `/views/${id}`);
    expect(gone.status, `delete view: HTTP ${gone.status} ${brief(gone.body)}`).toBe(204);
    await expect(item(page, id), 'the next refresh drops it from the list').toHaveCount(0, { timeout: 12_000 });
    failing = true;
    await page.evaluate((to) => { // the same as an in-page link: no page load
      window.history.pushState(null, '', to);
      window.dispatchEvent(new Event('cc:navigate'));
    }, `/tasks?view=${id}&state=DONE`);
    await expect(page.getByTestId('view-check-failed'), 'cannot be confirmed while reads fail').toBeVisible({ timeout: 12_000 });
    await expect(page.getByTestId('view-missing'), 'not claimed before a read succeeded').toHaveCount(0);
    expect(new URL(page.url()).searchParams.get('view'), 'the address is left alone meanwhile').toBe(id);
    await expect(page.locator('[data-testid="filter-chip"][data-field="state"]'), 'the screen follows the address').toBeVisible();
    await checkpoint(page, info, '02-cannot-confirm');

    failing = false; // the connection is back: the next refresh decides, no reload needed
    await expect(page.getByTestId('view-missing')).toBeVisible({ timeout: 12_000 });
    await expect(page.getByTestId('view-missing')).toContainText('這個檢視已不存在');
    await expect(page).toHaveURL(`${engineUrl()}/tasks`);
    await expect(page.getByTestId('view-check-failed')).toHaveCount(0);
    await expect(page.locator('[data-testid="filter-chip"][data-field="state"]'), 'the default screen').toHaveCount(0);
    await expect(page.getByTestId('tasks-total')).toBeVisible();
    await checkpoint(page, info, '03-gone-after-recovery');

    // 「重試」不必等下一次更新
    failing = true;
    await page.evaluate((to) => { window.history.pushState(null, '', to); window.dispatchEvent(new Event('cc:navigate')); }, `/tasks?view=${id}&state=DONE`);
    await expect(page.getByTestId('view-check-failed')).toBeVisible({ timeout: 12_000 });
    failing = false;
    await page.getByTestId('view-check-retry').click();
    await expect(page.getByTestId('view-missing')).toBeVisible({ timeout: 3000 });
    await expect(page).toHaveURL(`${engineUrl()}/tasks`);
  } finally {
    await op.call('DELETE', `/views/${id}`);
  }
});
