// G7-106 指定別人當 owner：畫面顯示的對象就是送出的對象 (FIX-W3 #2, #8; W3-2; extension case, not in the frozen catalog: dev
// regression).
// Given owner 是某個專案的 owner（可以提出新專案）；operator 是另一個啟用中的帳號
// When owner 開表單，把這個提案指定給 operator：
//      沒有 user_admin → 選「指定別人」輸入帳號名稱（先輸入一個不存在的帳號送出一次）；
//      有 user_admin → 從目錄選 operator，再把搜尋改成不含他的字串
// Then 不存在的帳號被拒絕並顯示「找不到這個帳號，或帳號已停用」；送出前畫面寫明提案會交給誰；目錄搜尋換字後選單仍顯示已選的人；
//      送出後 API 讀到的 owner_id 是 operator
// 需要整合者讓 POST /proposals 接受 owner_username（docs/dev/tickets/p2/FIX-W3.md 整合者補充）；那之前「沒有 user_admin」這一支會失敗。
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { grant, userOf } from '../support/s3';

type Proposal = { id: string; status: string; version: number; owner_id: string };

test('G7-106 | 指定別人當 owner：顯示的對象與送出的對象一致', {
  annotation: [{ type: 'case_id', description: 'G7-106' }, { type: 'requirement_id', description: 'W3-2 FIX-W3-2 FIX-W3-8' }],
}, async ({ page, request, playwright, consoleGuard }, info) => {
  const seeded = await seedBoard(request, `G7-106-${Date.now()}`);
  grant('owner', seeded.projectId);
  const other = userOf('operator');
  const opCtx = await playwright.request.newContext();
  const operatorId = (await (await engineLogin(opCtx, 'operator')).ok<{ id: string }>('/me')).id;
  await opCtx.dispose();
  const idea = `G7-106 ${Date.now()} 指定別人當 owner`;

  await webLogin(page, 'owner');
  await page.goto(`${engineUrl()}/proposals?new=1`);
  await expect(page.getByTestId('proposal-form')).toBeVisible();
  const me = await (await page.request.get(`${engineUrl()}/api/v1/me`)).json() as { roles: string[] };
  const summary = page.getByTestId('proposal-owner-summary');
  await page.getByTestId('proposal-idea').fill(idea);

  if (me.roles.includes('user_admin')) {
    await page.getByTestId('proposal-owner-search').fill(other);
    await page.getByTestId('proposal-owner').selectOption(operatorId);
    await page.getByTestId('proposal-owner-search').fill('zz-no-such-account-zz');
    await expect(page.getByTestId('proposal-owner-none')).toBeVisible();
    await expect(page.getByTestId('proposal-owner'), 'the picked person stays selected').toHaveValue(operatorId);
    await expect(summary).toContainText(other);
  } else {
    consoleGuard.allow(/status of 400 \(Bad Request\)/, 'the first submission names an account that does not exist, on purpose');
    await expect(page.getByTestId('proposal-owner'), 'no directory without user_admin').toHaveCount(0);
    await page.getByTestId('proposal-owner-other').check();
    await expect(summary).toHaveText('還沒輸入對方的帳號名稱。');
    await page.getByTestId('proposal-submit').click();
    await expect(page.getByTestId('error-banner'), 'nothing is sent without a name').toContainText('請輸入對方的帳號名稱');
    await page.getByTestId('proposal-owner-username').fill(`no-such-${Date.now()}`);
    await page.getByTestId('proposal-submit').click();
    await expect(page.getByTestId('error-banner')).toContainText('找不到這個帳號，或帳號已停用');
    await expect(page.getByTestId('proposal-idea'), 'the idea is kept').toHaveValue(idea);
    await page.getByTestId('proposal-owner-username').fill(other);
    await expect(summary).toContainText(`帳號「${other}」`);
  }
  await expect(summary).toContainText('由對方決定要不要建立專案');
  await checkpoint(page, info, '01-owner-chosen');
  await page.getByTestId('proposal-submit').click();

  await expect(page).toHaveURL(/\/proposals\/[0-9a-f-]{36}$/);
  const id = page.url().split('/').pop() as string;
  const owner = await engineLogin(request, 'owner');
  const made = await owner.ok<Proposal>(`/proposals/${id}`);
  expect(made.owner_id, 'the person shown is the person sent').toBe(operatorId);

  // 收尾：不留在規劃佇列
  const r = await owner.post<Proposal>(`/proposals/${id}/reject`, { expected_version: made.version }, false);
  expect(r.status, `cleanup reject HTTP ${r.status}`).toBe(200);
});
