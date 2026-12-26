// G7-103 提案被別人更新後再操作：顯示「資料已被別人更新」並重新讀取 (W3-4 expected_version; extension case, not in the frozen catalog:
// dev regression).
// Given owner 提出一個新專案提案（規劃中），畫面停在「拒絕」的確認
// When 同一時間這個提案已經從 API 被拒絕（版本前進），owner 才按下「確定拒絕」
// Then 畫面顯示「資料已被別人更新」，重新讀取後狀態是「已拒絕」，沒有可按的動作
import { test, expect } from '../support/fixtures';
import { engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { grant } from '../support/s3';

type Proposal = { id: string; status: string; version: number };

test('G7-103 | 過期的版本：告知並重新讀取', {
  annotation: [{ type: 'case_id', description: 'G7-103' }, { type: 'requirement_id', description: 'W3-4' }],
}, async ({ page, request, consoleGuard }) => {
  consoleGuard.allow(/status of 409 \(Conflict\)/, 'the proposal was changed elsewhere first: the stale decision is refused on purpose');
  const seeded = await seedBoard(request, `G7-103-${Date.now()}`);
  grant('owner', seeded.projectId);
  const owner = await engineLogin(request, 'owner');
  const made = await owner.post<Proposal>('/proposals', { idea: `G7-103 ${Date.now()} 版本衝突測試` });
  expect(made.status, `create proposal HTTP ${made.status}`).toBe(201);
  const id = made.body.id;

  await webLogin(page, 'owner');
  await page.goto(`${engineUrl()}/proposals/${id}`);
  const view = page.getByTestId('proposal-page');
  await expect(view).toHaveAttribute('data-state', 'planning');
  await page.getByTestId('proposal-reject').click();
  await expect(page.getByTestId('proposal-confirm')).toBeVisible();

  // Hold the page's own re-reads so the stale version is what the click sends (network timing only; nothing is faked).
  let release: () => void = () => undefined;
  const held = new Promise<void>((r) => { release = r; });
  const early = new Set<unknown>(); // the page's re-reads that started before the refusal (the timer's, not the reaction to it)
  let refused = false;
  await page.route(`**/api/v1/proposals/${id}`, async (route) => {
    if (!refused) early.add(route.request());
    await held;
    await route.continue();
  });
  const current = await owner.ok<Proposal>(`/proposals/${id}`);
  const r = await owner.post<Proposal>(`/proposals/${id}/reject`, { expected_version: current.version }, false);
  expect(r.status, `background reject HTTP ${r.status}`).toBe(200);

  const stale = page.waitForResponse((res) => res.url().endsWith(`/api/v1/proposals/${id}/reject`) && res.request().method() === 'POST');
  // RW3: the re-read that the 409 itself causes, not a timer tick that happened to come later
  const reread = page.waitForRequest((req) => req.method() === 'GET' && req.url().endsWith(`/api/v1/proposals/${id}`) && refused && !early.has(req));
  // set in the order the browser reports events, so a re-read reported after the refusal is known to follow it
  page.on('response', (res) => { if (res.request().method() === 'POST' && res.url().endsWith(`/api/v1/proposals/${id}/reject`)) refused = true; });
  await page.getByTestId('proposal-confirm-yes').click();
  const answer = await stale;
  expect(answer.status(), 'the stale decision is refused').toBe(409);
  expect((answer.request().postDataJSON() as { expected_version: number }).expected_version, 'the version that was on screen was sent').toBe(current.version);
  await expect(page.getByTestId('error-banner')).toContainText('資料已被別人更新');
  await reread;
  release();
  await expect(view).toHaveAttribute('data-state', 'rejected');
  await expect(view.getByTestId('proposal-reject')).toHaveCount(0);
  await expect(view.getByTestId('proposal-no-actions')).toBeVisible();
});
