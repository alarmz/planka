// PM5-10 收件匣：打開項目時「標為已讀」失敗，提示不會跟著換頁消失 (PM5-R10; README UX 規則 1; FIX-W7 第 6 項; extension case, not
// in the frozen catalog: dev regression).
// Given operator 的收件匣有兩個未讀的「放行」項目；「標為已讀」的請求會失敗（測試攔截 POST /me/inbox/read 回 500）
// When 點第一列；恢復後按「再試一次」；回到收件匣，請求又會失敗時點第二列，按「不標記，直接前往」
// Then 失敗時留在收件匣，看得到錯誤提示，那一列仍是未讀、選單上的數字不變；「再試一次」成功後到任務頁，數字減一；
//      「不標記，直接前往」到任務頁，那個項目仍是未讀
import { test, expect, checkpoint } from '../support/fixtures';
import { approvedTask, engineLogin, engineUrl, pollUntil, seedBoard, webLogin } from '../support/s1';

type Item = { key: string; type: string; unread: boolean };
type Inbox = { items: Item[]; unread_count: number };

test('PM5-10 | 收件匣：打開項目時已讀失敗的提示與重試', {
  annotation: [{ type: 'case_id', description: 'PM5-10' }, { type: 'requirement_id', description: 'PM5-R10' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(240_000);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 500/, 'the test answers POST /me/inbox/read with 500 on purpose');
  const label = `PM5-10-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const a = await approvedTask(op, seeded.projectId, `${label} 第一個`);
  const b = await approvedTask(op, seeded.projectId, `${label} 第二個`);
  const [keyA, keyB] = [`release:${a.id}`, `release:${b.id}`];
  const before = await pollUntil(() => op.ok<Inbox>('/me/inbox'), (x) => [keyA, keyB].every((k) => x.items.some((i) => i.key === k && i.unread)),
    { timeoutMs: 30_000, message: 'precondition: two unread 放行 items' });
  const unreadOf = async (key: string) => (await op.ok<Inbox>('/me/inbox')).items.find((i) => i.key === key)?.unread;

  let failing = true;
  await page.route('**/api/v1/me/inbox/read', (route) => (failing
    ? route.fulfill({ status: 500, json: { code: 'internal', message: 'test: injected failure' } }) : route.continue()));

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/inbox`);
  const rowA = page.locator(`[data-testid="inbox-row"][data-key="${keyA}"]`);
  const rowB = page.locator(`[data-testid="inbox-row"][data-key="${keyB}"]`);
  const badge = page.getByTestId('inbox-unread');
  const notice = page.getByTestId('inbox-mark-error');
  await expect(badge).toHaveText(String(before.unread_count));

  await rowA.getByTestId('inbox-open').click();
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('無法更新已讀狀態');
  await expect(page, 'the message would be gone with the page: stay').toHaveURL(/\/inbox$/);
  await expect(rowA, 'the row is not shown as read').toHaveAttribute('data-unread', 'true');
  await expect(badge).toHaveText(String(before.unread_count));
  expect(await unreadOf(keyA)).toBe(true);
  await expect(page.getByTestId('inbox-mark-retry')).toHaveText('再試一次');
  await expect(page.getByTestId('inbox-open-anyway')).toHaveAttribute('href', `/tasks/${a.id}`);
  await checkpoint(page, info, '01-mark-failed');

  failing = false;
  await page.getByTestId('inbox-mark-retry').click();
  await expect(page, 'the retry marks it and goes on').toHaveURL(new RegExp(`/tasks/${a.id}$`));
  await expect(page.getByTestId('task-head')).toContainText(`${label} 第一個`);
  await expect(badge).toHaveText(String(before.unread_count - 1));
  expect(await unreadOf(keyA)).toBe(false);

  await page.goBack();
  await expect(rowA).toHaveAttribute('data-unread', 'false');
  await expect(notice, 'a solved problem is not shown again').toHaveCount(0);
  failing = true;
  await rowB.getByTestId('inbox-open').click();
  await expect(notice).toBeVisible();
  await expect(page).toHaveURL(/\/inbox$/);
  await page.getByTestId('inbox-open-anyway').click();
  await expect(page, 'going on without the mark').toHaveURL(new RegExp(`/tasks/${b.id}$`));
  await expect(page.getByTestId('task-head')).toContainText(`${label} 第二個`);
  expect(await unreadOf(keyB), 'not marked: still unread').toBe(true);
  await expect(badge).toHaveText(String(before.unread_count - 1));
});
