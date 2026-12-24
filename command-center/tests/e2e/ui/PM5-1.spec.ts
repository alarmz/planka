// PM5-1 收件匣：選單上的未讀數字與清單一致，點開一個項目後數字減一並抵達處理的地方 (PM5-R10; ADR-0028 §6; extension case,
// not in the frozen catalog: dev regression).
// Given operator 的專案裡有一個已核准、等待放行的任務（收件匣的「放行」項目，未讀）
// When operator 打開收件匣，再點那一列
// Then 選單「收件匣」旁的數字 ＝ API 的 unread_count ＝ 清單裡未讀（粗體、藍點）的列數；那一列寫著類型「放行」與任務標題；
//      點了之後到該任務的頁面，選單上的數字少一；回到收件匣那一列不再是未讀
import { test, expect, checkpoint } from '../support/fixtures';
import { approvedTask, engineLogin, engineUrl, pollUntil, seedBoard, webLogin } from '../support/s1';

type Item = { key: string; type: string; title: string; unread: boolean; link: string };
type Inbox = { items: Item[]; unread_count: number };

test('PM5-1 | 收件匣：未讀數字與清單一致，點開後減一並到任務頁', {
  annotation: [{ type: 'case_id', description: 'PM5-1' }, { type: 'requirement_id', description: 'PM5-R10' }],
}, async ({ page, request }, info) => {
  test.setTimeout(240_000);
  const label = `PM5-1-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const task = await approvedTask(op, seeded.projectId, `${label} 等你放行`);
  const key = `release:${task.id}`;
  const before = await pollUntil(() => op.ok<Inbox>('/me/inbox'), (b) => b.items.some((i) => i.key === key && i.unread),
    { timeoutMs: 30_000, message: 'precondition: the approved task is an unread 放行 item of the operator' });
  expect(before.unread_count, 'precondition: something is unread').toBeGreaterThan(0);

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/inbox`);
  const row = page.locator(`[data-testid="inbox-row"][data-key="${key}"]`);
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute('data-type', 'release');
  await expect(row).toHaveAttribute('data-unread', 'true');
  await expect(row, 'the type is written, not only drawn').toContainText('放行');
  await expect(row).toContainText(`${label} 等你放行`);
  await expect(row.getByTestId('inbox-open'), 'unread rows are bold').toHaveCSS('font-weight', '700');
  await expect(row.getByTestId('inbox-dot'), 'unread rows have the dot').toBeVisible();

  const badge = page.getByTestId('inbox-unread');
  await expect(page.getByTestId('nav-inbox'), 'the number sits in the 收件匣 menu entry').toContainText('收件匣');
  await expect(badge, 'menu number = unread_count').toHaveText(String(before.unread_count));
  if (before.items.length < 200) {  // the list is capped at 200 rows; below the cap every unread item is on screen
    await expect(page.locator('[data-testid="inbox-row"][data-unread="true"]'), 'menu number = unread rows in the list')
      .toHaveCount(before.unread_count);
  }
  await checkpoint(page, info, '01-inbox-unread');

  await row.getByTestId('inbox-open').click();
  await expect(page, 'a 放行 item opens the task page').toHaveURL(new RegExp(`/tasks/${task.id}$`));
  await expect(page.getByTestId('task-head')).toContainText(`${label} 等你放行`);
  await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'HOLD');
  if (before.unread_count === 1) await expect(badge, 'nothing unread: no number').toHaveCount(0);
  else await expect(badge, 'one fewer after opening').toHaveText(String(before.unread_count - 1));
  const after = await op.ok<Inbox>('/me/inbox');
  expect(after.unread_count, 'the server agrees').toBe(before.unread_count - 1);
  expect(after.items.find((i) => i.key === key)?.unread, 'opening marked it read; it stays until it is handled').toBe(false);
  await checkpoint(page, info, '02-task-page');

  await page.goBack();
  await expect(row).toHaveAttribute('data-unread', 'false');
  await expect(row.getByTestId('inbox-open'), 'read rows are not bold').toHaveCSS('font-weight', '400');
  await expect(row.getByTestId('inbox-dot')).toHaveCount(0);
});
