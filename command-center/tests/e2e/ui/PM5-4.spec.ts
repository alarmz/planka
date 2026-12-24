// PM5-4 收件匣：類型篩選只留下該類型，網址記住選擇 (PM5-R12; ADR-0028 §3, §6; extension case, not in the frozen catalog:
// dev regression).
// Given owner 的收件匣同時有「核准任務」（operator 送出、等 owner 核准）與「放行」（已核准、還沒放行）
// When owner 依序點「核准」「放行」「全部」，並重新整理、按上一頁、直接貼上帶 type 的網址
// Then 清單只剩所選類型的列；選擇寫在網址的 type；重新整理、上一頁、貼連結都得到同一個畫面；「全部」把 type 從網址拿掉
import { test, expect, checkpoint } from '../support/fixtures';
import { approvedTask, brief, draftTask, engineLogin, engineUrl, pollUntil, seedBoard, webLogin } from '../support/s1';
import { grant } from '../support/s3';
import { request as pwRequest, type Page } from '@playwright/test';

type Item = { key: string; type: string; unread: boolean };
type Inbox = { items: Item[]; unread_count: number };
const APPROVALS = ['spec_approval', 'task_approval', 'merge_approval'];
const types = (page: Page) => page.getByTestId('inbox-row').evaluateAll((rows) => rows.map((r) => r.getAttribute('data-type')));

test('PM5-4 | 收件匣：類型篩選與網址', {
  annotation: [{ type: 'case_id', description: 'PM5-4' }, { type: 'requirement_id', description: 'PM5-R12' }],
}, async ({ page, request }, info) => {
  test.setTimeout(240_000);
  const label = `PM5-4-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  grant('owner', seeded.projectId);
  const op = await engineLogin(request, 'operator');
  const held = await approvedTask(op, seeded.projectId, `${label} 等放行`);
  const draft = await draftTask(op, seeded.projectId, `${label} 等核准`);
  const submitted = await op.post(`/tasks/${draft.id}/commands`, { command: 'submit', expected_version: draft.version });
  expect(submitted.status, `submit HTTP ${submitted.status} ${brief(submitted.body)}`).toBe(200);
  const approvalId = (await op.task(draft.id)).approval_id;
  const releaseKey = `release:${held.id}`;
  const approvalKey = `task-approval:${approvalId}`;
  const owner = await engineLogin(await pwRequest.newContext(), 'owner');
  await pollUntil(() => owner.ok<Inbox>('/me/inbox'), (x) => [releaseKey, approvalKey].every((k) => x.items.some((i) => i.key === k)),
    { timeoutMs: 30_000, message: 'precondition: the owner has one 核准任務 and one 放行 item' });

  await webLogin(page, 'owner');
  await page.goto(`${engineUrl()}/inbox`);
  const release = page.locator(`[data-testid="inbox-row"][data-key="${releaseKey}"]`);
  const approval = page.locator(`[data-testid="inbox-row"][data-key="${approvalKey}"]`);
  await expect(release).toBeVisible();
  await expect(approval).toBeVisible();
  await expect(approval).toContainText('核准任務');
  await expect(page.getByTestId('inbox-filter-all')).toHaveAttribute('aria-pressed', 'true');
  for (const [id, text] of [['all', '全部'], ['question', '提問'], ['approval', '核准'], ['release', '放行'], ['attention', '需要處理']]) {
    await expect(page.getByTestId(`inbox-filter-${id}`)).toHaveText(text);
  }

  await page.getByTestId('inbox-filter-approval').click();
  await expect(page).toHaveURL(/\/inbox\?type=approval$/);
  await expect(release, '放行 is filtered out').toHaveCount(0);
  await expect(approval).toBeVisible();
  expect((await types(page)).every((t) => APPROVALS.includes(t ?? '')), 'only approval rows are left').toBe(true);
  await expect(page.getByTestId('inbox-filter-approval')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('inbox-filter-all')).toHaveAttribute('aria-pressed', 'false');
  await checkpoint(page, info, '01-filter-approval');

  await page.reload();
  await expect(approval, 'reload keeps the filter').toBeVisible();
  await expect(release).toHaveCount(0);
  await expect(page.getByTestId('inbox-filter-approval')).toHaveAttribute('aria-pressed', 'true');

  await page.getByTestId('inbox-filter-release').click();
  await expect(page).toHaveURL(/\/inbox\?type=release$/);
  await expect(release).toBeVisible();
  await expect(approval).toHaveCount(0);
  expect((await types(page)).every((t) => t === 'release'), 'only 放行 rows are left').toBe(true);

  await page.goBack();
  await expect(page, 'back returns to the previous filter').toHaveURL(/\/inbox\?type=approval$/);
  await expect(approval).toBeVisible();
  await expect(release).toHaveCount(0);

  await page.getByTestId('inbox-filter-all').click();
  await expect(page, '全部 removes the parameter').toHaveURL(/\/inbox$/);
  await expect(release).toBeVisible();
  await expect(approval).toBeVisible();

  await page.goto(`${engineUrl()}/inbox?type=release`);  // a pasted link
  await expect(release).toBeVisible();
  await expect(approval).toHaveCount(0);
  await expect(page.getByTestId('inbox-filter-release')).toHaveAttribute('aria-pressed', 'true');
});
