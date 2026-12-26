// G7-101 提出新專案：表單 → 提案頁（規劃中）→ 清單 → 拒絕（要確認）(W3-1, W3-2, W3-3, W3-4; ADR-0022 §2.6; extension case, not in
// the frozen catalog: dev regression).
// Given owner 是某個專案的 owner（所以可以提出新專案）；outsider 沒有任何專案也沒有全域角色
// When owner 開「提案」頁按「提出新專案」，填構想送出；回清單；再進提案頁按「拒絕」並確認
// Then 送出後進入該提案頁，狀態「規劃中」、看得到構想與「AI 起草的規格一樣要 owner 核准」的說明；清單有這一筆（來源 人、owner 你）；
//      拒絕前有確認文字（寫明對象與後果），取消不會送出；確認後狀態「已拒絕」且沒有任何動作；API 讀到的狀態一致；
//      outsider 看不到「提出新專案」，直接開別人的提案網址顯示無權限而不是空白
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { grant } from '../support/s3';

type Proposal = { id: string; status: string; version: number; idea: string; project_id: string | null };

test('G7-101 | 提出新專案、在清單看到、拒絕', {
  annotation: [{ type: 'case_id', description: 'G7-101' }, { type: 'requirement_id', description: 'W3-1 W3-2 W3-3 W3-4' }],
}, async ({ page, request, consoleGuard }, info) => {
  consoleGuard.allow(/status of 404 \(Not Found\)/, 'the last step: an outsider opens someone else\'s proposal and is refused');
  const seeded = await seedBoard(request, `G7-101-${Date.now()}`);
  grant('owner', seeded.projectId);
  const idea = `G7-101 ${Date.now()} 做一個訂便當系統，每天十點前收單`;

  await webLogin(page, 'owner');
  await page.getByTestId('nav-proposals').click();
  await expect(page.getByTestId('proposals-page')).toBeVisible();
  await expect(page.getByTestId('proposals-intro')).toContainText('owner 核准後才會建立任務、派工');

  // 表單：只用鍵盤也能開啟；沒填構想不能送
  await expect(page.getByTestId('proposals-page')).toHaveAttribute('data-me', 'ready');
  await page.getByTestId('proposal-new').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('proposal-form')).toBeVisible();
  await expect(page.getByTestId('proposal-idea'), 'the form takes the focus').toBeFocused();
  await expect(page.getByTestId('proposal-submit')).toBeDisabled();
  // the repo target field is for repo_admin only; whether this stack's owner holds that role depends on earlier suites
  const me = await (await page.request.get(`${engineUrl()}/api/v1/me`)).json() as { roles: string[] };
  await expect(page.getByTestId('proposal-target'), 'the repo target field shows for repo_admin and for nobody else')
    .toHaveCount(me.roles.includes('repo_admin') ? 1 : 0);
  // 指定 owner 預設是自己：user_admin 用目錄選單，其他人用「我自己／輸入對方的帳號名稱」(FIX-W3 #8)
  if (me.roles.includes('user_admin')) await expect(page.getByTestId('proposal-owner')).toHaveValue('');
  else await expect(page.getByTestId('proposal-owner-self')).toBeChecked();
  await expect(page.getByTestId('proposal-owner-summary')).toContainText('由你自己決定');
  await page.getByTestId('proposal-idea').fill(idea);
  await checkpoint(page, info, '01-form');
  await page.getByTestId('proposal-submit').click();

  // 送出後進入該提案頁
  await expect(page).toHaveURL(/\/proposals\/[0-9a-f-]{36}$/);
  const id = page.url().split('/').pop() as string;
  const view = page.getByTestId('proposal-page');
  await expect(view).toHaveAttribute('data-state', 'planning');
  await expect(view.getByTestId('proposal-status')).toHaveText('規劃中');
  await expect(view.getByTestId('proposal-idea-text')).toHaveText(idea);
  await expect(view.getByTestId('proposal-working')).toBeVisible();
  await expect(view.getByTestId('proposal-approval-note')).toHaveText('AI 起草的規格和人寫的一樣，要 owner 核准後才會建立任務、派工。');
  await expect(view.getByTestId('proposal-create'), 'nothing to create while planning').toHaveCount(0);
  await checkpoint(page, info, '02-planning');

  // 清單
  await page.getByTestId('proposal-crumb').getByRole('link').click();
  const row = page.locator(`[data-testid="proposal-row"][data-id="${id}"]`);
  await expect(row).toHaveAttribute('data-state', 'planning');
  await expect(row.getByTestId('proposal-source')).toHaveText('人');
  await expect(row).toContainText('你');
  await page.setViewportSize({ width: 1024, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'no horizontal page scroll @1024')
    .toBeLessThanOrEqual(0);
  await row.getByTestId('proposal-link').click();

  // 拒絕：先確認；取消不送出
  await page.getByTestId('proposal-reject').click();
  await expect(page.getByTestId('proposal-confirm-text')).toContainText('不能復原');
  await expect(page.getByTestId('proposal-confirm-text')).toContainText('訂便當系統');
  await expect(page.getByTestId('proposal-confirm-no'), 'a destructive confirmation starts on 取消').toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('proposal-confirm')).toHaveCount(0);
  const owner = await engineLogin(request, 'owner');
  expect((await owner.ok<Proposal>(`/proposals/${id}`)).status, 'cancelled confirmation sends nothing').toBe('planning');
  await page.getByTestId('proposal-reject').click();
  await page.getByTestId('proposal-confirm-yes').click();
  await expect(view).toHaveAttribute('data-state', 'rejected');
  await expect(view.getByTestId('proposal-status')).toHaveText('已拒絕');
  await expect(view.getByTestId('proposal-notice')).toHaveText('提案已拒絕。');
  await expect(view.getByTestId('proposal-no-actions')).toBeVisible();
  await expect(view.getByTestId('proposal-reject')).toHaveCount(0);
  await checkpoint(page, info, '03-rejected');
  expect((await owner.ok<Proposal>(`/proposals/${id}`)).status).toBe('rejected');

  // outsider：沒有表單；別人的提案顯示無權限
  await page.context().clearCookies();
  await webLogin(page, 'outsider');
  await page.goto(`${engineUrl()}/proposals`);
  await expect(page.getByTestId('proposals-page')).toBeVisible();
  await expect(page.getByTestId('proposals-empty').or(page.getByTestId('proposals-table'))).toBeVisible();
  // RW3: the button depends on GET /me; only once that has answered does "no button" mean "not allowed"
  await expect(page.getByTestId('proposals-page'), 'GET /me has answered').toHaveAttribute('data-me', 'ready');
  await expect(page.getByTestId('proposal-new'), 'no project_creator role and owns no project').toHaveCount(0);
  await expect(page.locator(`[data-testid="proposal-row"][data-id="${id}"]`), 'someone else\'s proposal is not listed').toHaveCount(0);
  await page.goto(`${engineUrl()}/proposals/${id}`);
  await expect(page.getByTestId('error-banner')).toContainText('找不到此資源，或你沒有此專案的權限');
  await expect(page.getByTestId('proposal-page')).toHaveCount(0);
});
