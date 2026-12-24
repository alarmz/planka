// PM5-5 收件匣：只用鍵盤移動、切換已讀、打開 (PM5-R13; ADR-0028 §6; extension case, not in the frozen catalog: dev regression).
// Given operator 的收件匣有至少兩個未讀項目
// When 不碰滑鼠：按 J、K、↓、↑ 移動，按 U 切換已讀，按 Enter 打開
// Then 焦點依清單順序移動並有可見外框；U 把目前那一列在已讀與未讀之間切換（選單數字跟著變）；Enter 到該項目的任務頁並標成已讀；
//      頁面底部有一行快捷鍵提示
import { test, expect, checkpoint } from '../support/fixtures';
import { approvedTask, engineLogin, engineUrl, pollUntil, seedBoard, webLogin } from '../support/s1';
import type { Page } from '@playwright/test';

type Item = { key: string; type: string; unread: boolean };
type Inbox = { items: Item[]; unread_count: number };
const focusedKey = (page: Page) => page.evaluate(() => document.activeElement?.closest('[data-testid="inbox-row"]')?.getAttribute('data-key') ?? null);

test('PM5-5 | 收件匣：J／K／Enter／U 鍵盤操作', {
  annotation: [{ type: 'case_id', description: 'PM5-5' }, { type: 'requirement_id', description: 'PM5-R13' }],
}, async ({ page, request }, info) => {
  test.setTimeout(240_000);
  const label = `PM5-5-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const a = await approvedTask(op, seeded.projectId, `${label} 第一個`);
  const b = await approvedTask(op, seeded.projectId, `${label} 第二個`);
  const mine = `release:${a.id}`;
  const before = await pollUntil(() => op.ok<Inbox>('/me/inbox'),
    (x) => [mine, `release:${b.id}`].every((k) => x.items.some((i) => i.key === k && i.unread)),
    { timeoutMs: 30_000, message: 'precondition: two unread 放行 items' });

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/inbox`);
  await expect(page.locator(`[data-testid="inbox-row"][data-key="${mine}"]`)).toBeVisible();
  await expect(page.getByTestId('inbox-hint'), 'the hint line names the keys').toContainText(/J.*K.*Enter.*U/);
  const keys = await page.getByTestId('inbox-row').evaluateAll((rows) => rows.map((r) => r.getAttribute('data-key')));
  expect(keys.length, 'precondition: at least two rows').toBeGreaterThanOrEqual(2);

  await page.keyboard.press('j');
  expect(await focusedKey(page), 'J from nowhere lands on the first row').toBe(keys[0]);
  await expect(page.locator('[data-testid="inbox-open"]:focus'), 'the focused row has a visible outline').not.toHaveCSS('outline-style', 'none');
  await page.keyboard.press('j');
  expect(await focusedKey(page), 'J moves down').toBe(keys[1]);
  await page.keyboard.press('k');
  expect(await focusedKey(page), 'K moves up').toBe(keys[0]);
  await page.keyboard.press('k');
  expect(await focusedKey(page), 'K on the first row stays').toBe(keys[0]);
  await page.keyboard.press('ArrowDown');
  expect(await focusedKey(page), '↓ moves down like J').toBe(keys[1]);
  await page.keyboard.press('ArrowUp');
  expect(await focusedKey(page), '↑ moves up like K').toBe(keys[0]);
  await checkpoint(page, info, '01-focus');

  for (let i = 0; i < keys.length && (await focusedKey(page)) !== mine; i++) await page.keyboard.press('j');
  expect(await focusedKey(page), 'reached my row with J only').toBe(mine);
  const row = page.locator(`[data-testid="inbox-row"][data-key="${mine}"]`);
  const badge = page.getByTestId('inbox-unread');
  await expect(row).toHaveAttribute('data-unread', 'true');
  await page.keyboard.press('u');
  await expect(row, 'U marks the focused row read').toHaveAttribute('data-unread', 'false');
  if (before.unread_count === 1) await expect(badge).toHaveCount(0); else await expect(badge).toHaveText(String(before.unread_count - 1));
  expect(await focusedKey(page), 'the focus stays on the row').toBe(mine);
  await page.keyboard.press('u');
  await expect(row, 'U again marks it unread').toHaveAttribute('data-unread', 'true');
  await expect(badge).toHaveText(String(before.unread_count));
  expect((await op.ok<Inbox>('/me/inbox')).items.find((i) => i.key === mine)?.unread).toBe(true);

  await page.keyboard.press('Enter');
  await expect(page, 'Enter opens the focused item').toHaveURL(new RegExp(`/tasks/${a.id}$`));
  await expect(page.getByTestId('task-head')).toContainText(`${label} 第一個`);
  expect((await op.ok<Inbox>('/me/inbox')).items.find((i) => i.key === mine)?.unread, 'opening marked it read').toBe(false);
});
