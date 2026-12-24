// PM5-7 收件匣：「全部標為已讀」永遠是整個收件匣，不受類型篩選與 200 筆上限影響 (PM5-R11; 契約 §3.2; FIX-W7 第 2 項; extension
// case, not in the frozen catalog: dev regression).
// Given owner 的收件匣同時有未讀的「核准任務」與「放行」
// When 篩選「核准」後按「全部標為已讀」；之後把放行那一筆改回未讀，切到一個沒有項目的類型再按一次
// Then 送出的是 { all: true, read: true }；另一個類型的項目也變已讀，選單上的數字消失；篩選結果是空的時候，只要整個收件匣還有
//      未讀，按鈕仍可以按
// 第二個案例（測試攔截 GET /me/inbox 與 POST /me/inbox/read，因為要 201 筆）：清單列出的 200 筆都已讀、第 201 筆未讀時，按鈕
// 可以按，按了之後數字消失。
import { test, expect, checkpoint } from '../support/fixtures';
import { approvedTask, brief, draftTask, engineLogin, engineUrl, pollUntil, seedBoard, webLogin } from '../support/s1';
import { grant } from '../support/s3';
import { request as pwRequest, type Page, type Request } from '@playwright/test';

type Item = { key: string; type: string; title: string; project_id: string | null; project_name: string | null; task_id: string | null;
  since: string; unread: boolean; link: string };
type Inbox = { items: Item[]; unread_count: number };
const isInbox = (url: URL) => url.pathname === '/api/v1/me/inbox';
const isMark = (r: Request) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/v1/me/inbox/read';
const rowOf = (page: Page, key: string) => page.locator(`[data-testid="inbox-row"][data-key="${key}"]`);

test('PM5-7 | 收件匣：篩選後「全部標為已讀」仍是整個收件匣', {
  annotation: [{ type: 'case_id', description: 'PM5-7' }, { type: 'requirement_id', description: 'PM5-R11' }],
}, async ({ page, request }, info) => {
  test.setTimeout(240_000);
  const label = `PM5-7-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  grant('owner', seeded.projectId);
  const op = await engineLogin(request, 'operator');
  const held = await approvedTask(op, seeded.projectId, `${label} 等放行`);
  const draft = await draftTask(op, seeded.projectId, `${label} 等核准`);
  const submitted = await op.post(`/tasks/${draft.id}/commands`, { command: 'submit', expected_version: draft.version });
  expect(submitted.status, `submit HTTP ${submitted.status} ${brief(submitted.body)}`).toBe(200);
  const releaseKey = `release:${held.id}`;
  const approvalKey = `task-approval:${(await op.task(draft.id)).approval_id}`;
  const owner = await engineLogin(await pwRequest.newContext(), 'owner');
  const before = await pollUntil(() => owner.ok<Inbox>('/me/inbox'),
    (x) => [releaseKey, approvalKey].every((k) => x.items.some((i) => i.key === k && i.unread)),
    { timeoutMs: 30_000, message: 'precondition: the owner has an unread 核准任務 and an unread 放行 item' });

  await webLogin(page, 'owner');
  await page.goto(`${engineUrl()}/inbox?type=approval`);
  const all = page.getByTestId('inbox-mark-all');
  const badge = page.getByTestId('inbox-unread');
  await expect(rowOf(page, approvalKey)).toHaveAttribute('data-unread', 'true');
  await expect(rowOf(page, releaseKey), 'precondition: 放行 is filtered out').toHaveCount(0);
  await expect(badge).toHaveText(String(before.unread_count));
  await checkpoint(page, info, '01-filtered-unread');

  let sent = page.waitForRequest(isMark);
  await all.click();
  expect((await sent).postDataJSON(), 'the whole inbox, not the rows on screen').toEqual({ all: true, read: true });
  await expect(badge, 'the menu number is gone: the 放行 item is read too').toHaveCount(0);
  await expect(rowOf(page, approvalKey)).toHaveAttribute('data-unread', 'false');
  await expect(all, 'nothing left to mark').toBeDisabled();
  const after = await owner.ok<Inbox>('/me/inbox');
  expect(after.unread_count).toBe(0);
  expect(after.items.find((i) => i.key === releaseKey)?.unread, 'the item of the other type').toBe(false);
  await page.getByTestId('inbox-filter-all').click();
  await expect(rowOf(page, releaseKey)).toHaveAttribute('data-unread', 'false');
  await expect(page.locator('[data-testid="inbox-row"][data-unread="true"]')).toHaveCount(0);
  await checkpoint(page, info, '02-all-read');

  // a type with no item (the answer for 提問 is replaced: other suites may have left questions for the owner), one unread elsewhere
  expect((await owner.post('/me/inbox/read', { keys: [releaseKey], read: false }, false)).status).toBe(200);
  await page.route((url) => isInbox(url) && url.searchParams.get('type') === 'question',
    (route) => route.fulfill({ json: { items: [], unread_count: 0 } }));
  await page.goto(`${engineUrl()}/inbox?type=question`);
  await expect(page.getByTestId('inbox-empty')).toBeVisible();
  await expect(badge).toHaveText('1');
  await expect(all, 'the list is empty but the inbox has an unread item').toBeEnabled();
  sent = page.waitForRequest(isMark);
  await all.click();
  expect((await sent).postDataJSON()).toEqual({ all: true, read: true });
  await expect(badge).toHaveCount(0);
  await expect(all).toBeDisabled();
  expect((await owner.ok<Inbox>('/me/inbox')).unread_count).toBe(0);
});

test('PM5-7b | 收件匣：第 201 筆未讀也能「全部標為已讀」', {
  annotation: [{ type: 'case_id', description: 'PM5-7b' }, { type: 'requirement_id', description: 'PM5-R11' }],
}, async ({ page }, info) => {
  const listed: Item[] = Array.from({ length: 200 }, (_, n) => ({
    key: `release:00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, type: 'release', title: `PM5-7b 已讀的項目 ${n + 1}`,
    project_id: null, project_name: null, task_id: null, since: new Date(Date.UTC(2026, 11, 24) - n * 60_000).toISOString(),
    unread: false, link: '/inbox' }));
  let beyond = 1;  // unread items that are not among the 200 listed
  const marks: unknown[] = [];
  await page.route(isInbox, (route) => route.fulfill({ json: { items: listed, unread_count: beyond } }));
  await page.route('**/api/v1/me/inbox/read', (route) => {
    marks.push(route.request().postDataJSON());
    beyond = 0;
    return route.fulfill({ json: { marked: 201 } });
  });

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/inbox`);
  await expect(page.getByTestId('inbox-row')).toHaveCount(200);
  await expect(page.locator('[data-testid="inbox-row"][data-unread="true"]'), 'precondition: every listed row is read').toHaveCount(0);
  const all = page.getByTestId('inbox-mark-all');
  const badge = page.getByTestId('inbox-unread');
  await expect(badge).toHaveText('1');
  await expect(all, 'an unread item beyond the 200 listed can still be marked').toBeEnabled();
  await checkpoint(page, info, '01-unread-beyond-the-list');
  await all.click();
  await expect(badge).toHaveCount(0);
  await expect(all).toBeDisabled();
  expect(marks).toEqual([{ all: true, read: true }]);
});
