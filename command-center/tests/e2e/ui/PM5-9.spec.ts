// PM5-9 收件匣：同一列連按兩次 U，畫面與伺服器最後一致 (PM5-R13; FIX-W7 第 4 項; extension case, not in the frozen catalog: dev
// regression).
// Given operator 的收件匣有一個未讀的「放行」項目；第一個「標為已讀」的請求在路上被拖慢（測試攔截 POST /me/inbox/read，延遲後
//       照樣送到真的 Engine）
// When 聚焦那一列，不等回應連按兩次 U（已讀、再未讀）
// Then 兩個請求依按下的順序一個接一個送出（第二個在第一個回來之後才送）；畫面是未讀，伺服器也是未讀；再過幾輪更新仍然一致，
//      選單上的數字不變
import { test, expect, checkpoint } from '../support/fixtures';
import { approvedTask, engineLogin, engineUrl, pollUntil, seedBoard, webLogin } from '../support/s1';
import type { Page } from '@playwright/test';

type Item = { key: string; type: string; unread: boolean };
type Inbox = { items: Item[]; unread_count: number };
const focusedKey = (page: Page) => page.evaluate(() => document.activeElement?.closest('[data-testid="inbox-row"]')?.getAttribute('data-key') ?? null);

test('PM5-9 | 收件匣：連按兩次 U 不會留下相反的狀態', {
  annotation: [{ type: 'case_id', description: 'PM5-9' }, { type: 'requirement_id', description: 'PM5-R13' }],
}, async ({ page, request }, info) => {
  test.setTimeout(240_000);
  const label = `PM5-9-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const task = await approvedTask(op, seeded.projectId, `${label} 連按兩次`);
  const mine = `release:${task.id}`;
  const before = await pollUntil(() => op.ok<Inbox>('/me/inbox'), (x) => x.items.some((i) => i.key === mine && i.unread),
    { timeoutMs: 30_000, message: 'precondition: an unread 放行 item' });

  const log: string[] = [];
  let first = true;
  await page.route('**/api/v1/me/inbox/read', async (route) => {
    const what = (route.request().postDataJSON() as { read: boolean }).read ? 'read' : 'unread';
    log.push(`${what}:sent`);
    if (first) { first = false; await new Promise((done) => setTimeout(done, 1_500)); }
    const answer = await route.fetch();
    log.push(`${what}:answered ${answer.status()}`);
    await route.fulfill({ response: answer });
  });

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/inbox`);
  const row = page.locator(`[data-testid="inbox-row"][data-key="${mine}"]`);
  await expect(row).toHaveAttribute('data-unread', 'true');
  const count = await page.getByTestId('inbox-row').count();
  for (let i = 0; i < count && (await focusedKey(page)) !== mine; i++) await page.keyboard.press('j');
  expect(await focusedKey(page), 'precondition: my row has the focus').toBe(mine);

  await page.keyboard.press('u');
  await page.keyboard.press('u');
  await expect(row, 'the last thing asked for is shown at once').toHaveAttribute('data-unread', 'true');
  await expect.poll(() => log, { message: 'one request after the other, in the order of the keys', timeout: 15_000 })
    .toEqual(['read:sent', 'read:answered 200', 'unread:sent', 'unread:answered 200']);
  expect((await op.ok<Inbox>('/me/inbox')).items.find((i) => i.key === mine)?.unread, 'the server ends with what was asked last').toBe(true);
  await checkpoint(page, info, '01-after-two-toggles');

  // several refreshes later the row, the server and the menu number still agree
  for (let i = 0; i < 3; i++) {
    await page.waitForResponse((r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/v1/me/inbox', { timeout: 40_000 });
  }
  await page.waitForTimeout(6_000);
  await expect(row).toHaveAttribute('data-unread', 'true');
  await expect(page.getByTestId('inbox-unread')).toHaveText(String(before.unread_count));
  const after = await op.ok<Inbox>('/me/inbox');
  expect(after.items.find((i) => i.key === mine)?.unread).toBe(true);
  expect(after.unread_count).toBe(before.unread_count);

  // and one U is still one toggle
  await page.keyboard.press('u');
  await expect(row).toHaveAttribute('data-unread', 'false');
  await expect.poll(async () => (await op.ok<Inbox>('/me/inbox')).items.find((i) => i.key === mine)?.unread).toBe(false);
});
