// D7-102 一次性密碼登入後必須先改密碼 (W4-3; ADR-0026 §2.2; extension case, not in the frozen catalog: dev regression).
// Given 管理員（user_admin）建立一個本機帳號並重設密碼，得到一次性密碼
// When 那個人用一次性密碼登入，網址帶 next=/tasks；先試錯的目前密碼、太短的新密碼、兩次不一致、版本過期，最後正確地改密碼；
//      另一次重設後登入，按「登出」
// Then 改密碼之前只看得到改密碼表單，任務頁的內容沒有出現；每種錯誤有中文說明，送出後三個欄位都被清空；
//      成功後回到 /tasks、表單消失、/me 的 must_change_password 是 false、用新密碼可以再登入；按「登出」回到登入頁
import { randomBytes } from 'node:crypto';
import type { APIRequestContext, Page } from '@playwright/test';
import { test, expect, checkpoint } from '../support/fixtures';
import { EngineApi, engineAdmin, engineLogin, engineUrl, s1Env } from '../support/s1';

type Created = { id: string; username: string; version: number };
const secret = () => `${randomBytes(18).toString('base64url')}-Aa1`;

// ---- helpers this package needs and tests/e2e/support does not have (P2-WEB-CONTRACT §1.4); reported in .cc-dev/REPORT.md
/** operator with `user_admin`. Returns whether this call added the role, so the test removes only what it added. */
async function asUserAdmin(request: APIRequestContext): Promise<{ api: EngineApi; added: boolean }> {
  const before = await (await engineLogin(request, 'operator')).ok<{ roles: string[] }>('/me');
  const added = !before.roles.includes('user_admin');
  if (added) engineAdmin('grant', '--username', s1Env().CC_OPERATOR_USERNAME, '--role', 'user_admin');
  return { api: await engineLogin(request, 'operator'), added };   // a role change ends the account's sessions: log in again
}

/** A new local account, then a reset: the caller gets the one-time password (never logged, never in an assertion message). */
async function accountWithOneTimePassword(api: EngineApi, label: string): Promise<{ user: Created; oneTime: string }> {
  const username = `${label}-${randomBytes(4).toString('hex')}`.toLowerCase();
  const made = await api.post<{ id: string; version: number }>('/users', { username, password: secret() });
  expect(made.status, `POST /users -> ${made.status}`).toBe(201);
  return { user: { id: made.body.id, username, version: made.body.version }, oneTime: await resetPassword(api, made.body) };
}

async function resetPassword(api: EngineApi, user: { id: string; version: number }): Promise<string> {
  const r = await api.call<{ version: number; temporary_password: string }>('POST', `/users/${user.id}/reset-password`, { data: { expected_version: user.version } });
  expect(r.status, `POST /users/{id}/reset-password -> ${r.status}`).toBe(200);
  user.version = r.body.version;
  return r.body.temporary_password;
}

async function disable(api: EngineApi, id: string) {
  const row = (await api.ok<{ items: { id: string; version: number }[] }>('/users?q=d7-102')).items.find((u) => u.id === id);
  if (row) await api.call('PATCH', `/users/${id}`, { data: { expected_version: row.version, disabled: true } });
}

async function submitLogin(page: Page, username: string, password: string) {
  const form = page.getByTestId('login-form');
  await form.locator('input[name=username]').fill(username);
  await form.locator('input[name=password]').fill(password);
  await form.getByRole('button', { name: '登入' }).click();
}

async function fillGate(page: Page, current: string, next: string, confirm = next) {
  await page.getByTestId('password-current').fill(current);
  await page.getByTestId('password-new').fill(next);
  await page.getByTestId('password-confirm').fill(confirm);
}

async function expectCleared(page: Page) {
  for (const id of ['password-current', 'password-new', 'password-confirm']) await expect(page.getByTestId(id), `${id} is emptied after sending`).toHaveValue('');
}

test('D7-102 | 一次性密碼登入只看得到改密碼表單；改完回到原本要去的頁面', {
  annotation: [{ type: 'case_id', description: 'D7-102' }, { type: 'requirement_id', description: 'W4-3' }],
}, async ({ page, request, playwright, consoleGuard }, info) => {
  consoleGuard.allow(/status of 403 \(Forbidden\)/, 'until the password is changed the Engine refuses everything else; the shell\'s own polls get that answer');
  consoleGuard.allow(/status of (400|401|409) /, 'the refused password changes this test stages (wrong current password, stale version)');
  const adminCtx = await playwright.request.newContext();
  const admin = await asUserAdmin(adminCtx);
  const created: string[] = [];
  try {
    const { user, oneTime } = await accountWithOneTimePassword(admin.api, 'd7-102');
    created.push(user.id);
    const fresh = secret();

    await page.goto(`${engineUrl()}/login?next=${encodeURIComponent('/tasks')}`);
    await submitLogin(page, user.username, oneTime);
    await expect(page).toHaveURL(`${engineUrl()}/tasks`);
    const gate = page.getByTestId('password-gate');
    await expect(gate).toBeVisible();
    await expect(gate).toContainText('請先變更密碼');
    await expect(gate).toContainText(user.username);
    await expect(page.locator('main [data-testid]:not([data-testid^="password-"])'), 'nothing of the task page is rendered').toHaveCount(0);
    await expect(page.getByTestId('password-current')).toBeFocused();
    await checkpoint(page, info, '01-gate');

    // 太短：不送出，欄位保留
    await fillGate(page, oneTime, 'short');
    await page.getByTestId('password-form').evaluate((f: HTMLFormElement) => f.noValidate = true);   // the page's own message, not the browser bubble
    await page.getByTestId('password-submit').click();
    await expect(page.getByTestId('password-error')).toHaveText('新密碼太短：至少要 12 個字元。');
    // 兩次不一致
    await fillGate(page, oneTime, fresh, `${fresh}x`);
    await page.getByTestId('password-submit').click();
    await expect(page.getByTestId('password-error')).toHaveText('兩次輸入的新密碼不一致。');
    // 與目前相同
    await fillGate(page, oneTime, oneTime);
    await page.getByTestId('password-submit').click();
    await expect(page.getByTestId('password-error')).toHaveText('新密碼不可與目前的密碼相同。');

    // 目前密碼錯誤：伺服器拒絕，欄位清空
    await fillGate(page, secret(), fresh);
    await page.getByTestId('password-submit').click();
    await expect(page.getByTestId('password-error')).toHaveText('目前的密碼不正確。');
    await expectCleared(page);
    await expect(gate, 'still gated').toBeVisible();

    // 409 版本過期：真的 stack 上，別人改這個帳號會同時結束它的 session（變成 401），所以這一種回應由瀏覽器端攔截一次
    let sent: Record<string, unknown> = {};
    await page.route('**/api/v1/auth/change-password', async (route) => {
      sent = route.request().postDataJSON();
      await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ code: 'version_conflict', message: 'user changed; refresh and retry' }) });
    }, { times: 1 });
    await fillGate(page, oneTime, fresh);
    await page.getByTestId('password-submit').click();
    await expect(page.getByTestId('password-error')).toHaveText('帳號資料已被別人更新，已重新讀取。請再輸入一次。');
    await expectCleared(page);
    expect(typeof sent.expected_version, 'the form sends the version from GET /me').toBe('number');
    expect(Object.keys(sent).sort()).toEqual(['current_password', 'expected_version', 'new_password']);

    // 用鍵盤完成：Tab 走過三個欄位，Enter 送出
    await page.getByTestId('password-current').focus();
    await page.keyboard.type(oneTime);
    await page.keyboard.press('Tab');
    await page.keyboard.type(fresh);
    await page.keyboard.press('Tab');
    await page.keyboard.type(fresh);
    await page.keyboard.press('Enter');
    await expect(gate, 'the form is gone after the change').toHaveCount(0);
    await expect(page, 'back on the page the login was going to').toHaveURL(`${engineUrl()}/tasks`);
    const me = await page.request.get(`${engineUrl()}/api/v1/me`);
    expect((await me.json()).must_change_password).toBe(false);
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage }) + window.location.href), 'no password in storage or in the address')
      .not.toContain(fresh);
    await checkpoint(page, info, '02-changed');

    // 新密碼可以登入，而且不再被擋
    await page.context().clearCookies();
    await page.goto(`${engineUrl()}/login`);
    await submitLogin(page, user.username, fresh);
    await expect(page).toHaveURL(`${engineUrl()}/projects`);
    await expect(page.getByTestId('password-gate')).toHaveCount(0);

    // 再重設一次：不想改的人可以登出
    const row = (await admin.api.ok<{ items: Created[] }>(`/users?q=${user.username}`)).items.find((u) => u.id === user.id) as Created;
    const again = await resetPassword(admin.api, row);
    await page.context().clearCookies();
    await page.goto(`${engineUrl()}/login`);
    await submitLogin(page, user.username, again);
    await expect(page.getByTestId('password-gate')).toBeVisible();
    await page.setViewportSize({ width: 1024, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'no horizontal page scroll @1024')
      .toBeLessThanOrEqual(0);
    await page.getByTestId('password-logout').focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(`${engineUrl()}/login`);
    expect((await page.request.get(`${engineUrl()}/api/v1/me`)).status(), 'logged out').toBe(401);
  } finally {
    for (const id of created) await disable(admin.api, id).catch(() => undefined);
    if (admin.added) engineAdmin('revoke', '--username', s1Env().CC_OPERATOR_USERNAME, '--role', 'user_admin');
    await adminCtx.dispose();
  }
});
