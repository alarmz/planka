// G7-104 確認框開著的時候提案被別人改了：確認取消、請使用者重看，不會替他送出 (FIX-W3 #1; W3-4; extension case, not in the frozen
// catalog: dev regression).
// Given owner 提出一個新專案提案（規劃中），畫面停在「拒絕」的確認
// When 這個提案從 API 被拒絕（版本前進），而且畫面自己的輪詢先讀到了新版本
// Then 確認框改成說明「這個提案在你確認之前已經被更新」，沒有「確定」按鈕；畫面沒有送出任何決策請求；
//      關閉後看到最新狀態「已拒絕」，沒有可按的動作
// 「建立專案」的確認在另一個分頁退回重做後換了草稿，走的是同一段判斷（pinProblem，tests/web-unit FIX-W3 #1）；那個情境要有規劃
// agent 才做得出來，見 FIX-W3 回報。
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { grant } from '../support/s3';

type Proposal = { id: string; status: string; version: number };

test('G7-104 | 確認框開啟後提案被更新：取消確認並請使用者重看', {
  annotation: [{ type: 'case_id', description: 'G7-104' }, { type: 'requirement_id', description: 'W3-4 FIX-W3-1' }],
}, async ({ page, request }, info) => {
  const seeded = await seedBoard(request, `G7-104-${Date.now()}`);
  grant('owner', seeded.projectId);
  const owner = await engineLogin(request, 'owner');
  const made = await owner.post<Proposal>('/proposals', { idea: `G7-104 ${Date.now()} 確認框與輪詢` });
  expect(made.status, `create proposal HTTP ${made.status}`).toBe(201);
  const id = made.body.id;
  const decisions: string[] = [];
  page.on('request', (req) => { if (req.method() === 'POST' && req.url().includes(`/api/v1/proposals/${id}/`)) decisions.push(req.url()); });

  await webLogin(page, 'owner');
  await page.goto(`${engineUrl()}/proposals/${id}`);
  const view = page.getByTestId('proposal-page');
  await expect(view).toHaveAttribute('data-state', 'planning');
  await page.getByTestId('proposal-reject').click();
  const confirm = page.getByTestId('proposal-confirm');
  await expect(confirm).toHaveAttribute('data-stale', 'false');
  const seen = Number(await confirm.getAttribute('data-version'));

  const current = await owner.ok<Proposal>(`/proposals/${id}`);
  expect(current.version, 'the confirmation is about the version on screen').toBe(seen);
  const r = await owner.post<Proposal>(`/proposals/${id}/reject`, { expected_version: current.version }, false);
  expect(r.status, `background reject HTTP ${r.status}`).toBe(200);

  // the page re-reads every 3 s while planning: no click is needed for the confirmation to notice
  await expect(confirm).toHaveAttribute('data-stale', 'true', { timeout: 15_000 });
  await expect(page.getByTestId('proposal-confirm-stale')).toContainText('這個提案在你確認之前已經被更新');
  await expect(page.getByTestId('proposal-confirm-stale')).toContainText('沒有送出任何操作');
  await expect(page.getByTestId('proposal-confirm-yes'), 'nothing left to confirm').toHaveCount(0);
  await expect(page.getByTestId('proposal-confirm-no')).toBeFocused();
  await checkpoint(page, info, '01-stale-confirmation');

  await page.keyboard.press('Enter');
  await expect(confirm).toHaveCount(0);
  await expect(view).toHaveAttribute('data-state', 'rejected');
  await expect(view.getByTestId('proposal-reject')).toHaveCount(0);
  await expect(view.getByTestId('proposal-no-actions')).toBeVisible();
  expect(decisions, 'the page sent no decision of its own').toEqual([]);
});
