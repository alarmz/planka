// PM5-3 收件匣：「全部標為已讀」之後沒有粗體列，選單上的數字消失 (PM5-R11; ADR-0028 §6; extension case, not in the frozen
// catalog: dev regression).
// Given operator 的收件匣有至少兩個未讀項目
// When 按「全部標為已讀」
// Then 清單裡沒有未讀（粗體、藍點）的列，項目仍然在（已讀不等於處理掉）；選單「收件匣」旁沒有數字；重新整理後仍是如此；
//      按鈕在沒有未讀時不能按
import { test, expect, checkpoint } from '../support/fixtures';
import { approvedTask, engineLogin, engineUrl, pollUntil, seedBoard, webLogin } from '../support/s1';

type Item = { key: string; type: string; unread: boolean };
type Inbox = { items: Item[]; unread_count: number };

test('PM5-3 | 收件匣：全部標為已讀', {
  annotation: [{ type: 'case_id', description: 'PM5-3' }, { type: 'requirement_id', description: 'PM5-R11' }],
}, async ({ page, request }, info) => {
  test.setTimeout(240_000);
  const label = `PM5-3-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const a = await approvedTask(op, seeded.projectId, `${label} 第一個`);
  const b = await approvedTask(op, seeded.projectId, `${label} 第二個`);
  const keys = [`release:${a.id}`, `release:${b.id}`];
  await pollUntil(() => op.ok<Inbox>('/me/inbox'), (x) => keys.every((k) => x.items.some((i) => i.key === k && i.unread)),
    { timeoutMs: 30_000, message: 'precondition: two unread 放行 items' });

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/inbox`);
  const rows = page.getByTestId('inbox-row');
  const unread = page.locator('[data-testid="inbox-row"][data-unread="true"]');
  for (const k of keys) await expect(page.locator(`[data-testid="inbox-row"][data-key="${k}"]`)).toHaveAttribute('data-unread', 'true');
  await expect(page.getByTestId('inbox-unread')).toBeVisible();
  const total = await rows.count();
  await checkpoint(page, info, '01-before');

  const all = page.getByTestId('inbox-mark-all');
  await expect(all).toHaveText('全部標為已讀');
  await expect(all).toBeEnabled();
  await all.click();
  await expect(unread, 'no unread row is left').toHaveCount(0);
  await expect(page.getByTestId('inbox-dot')).toHaveCount(0);
  for (const k of keys) {
    await expect(page.locator(`[data-testid="inbox-row"][data-key="${k}"] [data-testid="inbox-open"]`), 'no bold row').toHaveCSS('font-weight', '400');
  }
  await expect(rows, 'read items stay: reading is not handling').toHaveCount(total);
  await expect(page.getByTestId('inbox-unread'), 'the menu number is gone').toHaveCount(0);
  await expect(all, 'nothing left to mark').toBeDisabled();
  expect((await op.ok<Inbox>('/me/inbox')).unread_count).toBe(0);
  await checkpoint(page, info, '02-all-read');

  await page.reload();
  await expect(page.locator(`[data-testid="inbox-row"][data-key="${keys[0]}"]`)).toHaveAttribute('data-unread', 'false');
  await expect(unread).toHaveCount(0);
  await expect(page.getByTestId('inbox-unread')).toHaveCount(0);
});
