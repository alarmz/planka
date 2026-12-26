// D7-102 一次性密碼登入後必須先改密碼 (W4-3; ADR-0026 §2.2; extension case, not in the frozen catalog: dev regression).
// Given 管理員（user_admin）建立一個本機帳號並重設密碼，得到一次性密碼
// When 那個人用一次性密碼登入，網址帶 next=/tasks；先試錯的目前密碼、太短的新密碼、兩次不一致、版本過期，最後正確地改密碼；
//      另一次重設後登入，按「登出」
// Then 改密碼之前只看得到改密碼表單，任務頁的內容沒有出現；每種錯誤有中文說明，送出後三個欄位都被清空；
//      成功後回到 /tasks、表單消失、/me 的 must_change_password 是 false、用新密碼可以再登入；按「登出」回到登入頁
import { randomBytes } from 'node:crypto';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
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

// ---- passwords never reach a failure report (RW4): they are typed through helpers that withhold Playwright's call log (it quotes
// the value), and every check about them is made into a boolean before it is asserted.
async function typeSecret(field: Locator, value: string) {
  try { await field.fill(value); } catch { throw new Error('could not fill a password field (value withheld)'); }
}
async function typeKeys(page: Page, value: string) {
  try { await page.keyboard.type(value); } catch { throw new Error('could not type a password (value withheld)'); }
}
const isEmpty = (field: Locator) => field.evaluate((el: HTMLInputElement) => el.value === '');

async function submitLogin(page: Page, username: string, password: string) {
  const form = page.getByTestId('login-form');
  await form.locator('input[name=username]').fill(username);
  await typeSecret(form.locator('input[name=password]'), password);   // secret-safe
  await form.getByRole('button', { name: '登入' }).click();
}

async function fillGate(page: Page, current: string, next: string, confirm = next) {
  await typeSecret(page.getByTestId('password-current'), current);   // secret-safe
  await typeSecret(page.getByTestId('password-new'), next);          // secret-safe
  await typeSecret(page.getByTestId('password-confirm'), confirm);   // secret-safe
}

async function expectCleared(page: Page) {
  for (const id of ['password-current', 'password-new', 'password-confirm']) {
    await expect.poll(() => isEmpty(page.getByTestId(id)), `${id} is emptied after sending`).toBe(true);
  }
}

const json = (body: unknown, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const CONFLICT = json({ code: 'version_conflict', message: 'user changed; refresh and retry' }, 409);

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
    consoleGuard.allow(/status of 500 /, 'the failed re-read of the account this test stages');
    consoleGuard.allow(/net::ERR_/, 'the lost answers this test stages (change-password, /me, logout)');

    // 登入後瀏覽器向 API 問了什麼：必須改密碼時，只可以是 /me 與 /auth/*（其他的 Engine 都會回 403）
    const asked: string[] = [];
    let meReads = 0;
    page.on('request', (r) => {
      const at = r.url().indexOf('/api/v1/');
      if (at < 0) return;
      const p = r.url().slice(at + '/api/v1'.length).split('?')[0];
      if (p === '/me') meReads += 1;
      else if (!p.startsWith('/auth/')) asked.push(`${r.method()} ${p}`);
    });

    await page.goto(`${engineUrl()}/login?next=${encodeURIComponent('/tasks')}`);
    await submitLogin(page, user.username, oneTime);
    await expect(page).toHaveURL(`${engineUrl()}/tasks`);
    const gate = page.getByTestId('password-gate');
    await expect(gate).toBeVisible();
    await expect(gate).toContainText('請先變更密碼');
    await expect(gate).toContainText(user.username);
    await expect(gate, 'a page of its own: it carries the product name').toContainText('Command Center');
    // 整個畫面（不只 main）：沒有選單、同步狀態、指令選單，也沒有任務頁的任何東西
    await expect(page.locator('[data-testid]:not([data-testid="password-gate"]):not([data-testid="password-gate"] *)'),
      'everything on screen belongs to the password form').toHaveCount(0);
    for (const id of ['nav-inbox', 'nav-tasks', 'sync-status']) await expect(page.getByTestId(id), `${id} is not rendered`).toHaveCount(0);
    await expect(page.locator('header.top'), 'no shell around the form').toHaveCount(0);
    await expect(page.getByTestId('password-current')).toBeFocused();
    await page.waitForTimeout(2500);   // longer than the shell's 2 s sync poll: it would have asked by now
    expect(asked, 'no request the Engine refuses while the password change is due').toEqual([]);
    await checkpoint(page, info, '01-gate');

    // 太短：不送出，欄位保留。表單自己檢查並用中文說明（不是瀏覽器的原生提示）
    await fillGate(page, oneTime, 'short');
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
    // 只留欄位名稱與版本；整包內容（含兩個密碼）不離開攔截函式
    const sent: { keys: string[]; version: unknown }[] = [];
    const stageChange = (answer: ReturnType<typeof json> | 'lost') => page.route('**/api/v1/auth/change-password', async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;   // secret-safe: reduced to names and the version on the next line
      sent.push({ keys: Object.keys(body).sort(), version: body.expected_version });
      await (answer === 'lost' ? route.abort('failed') : route.fulfill(answer));
    }, { times: 1 });
    const realMe = await (await page.request.get(`${engineUrl()}/api/v1/me`)).json() as { version: number; must_change_password: boolean };
    const submitGate = async () => { await fillGate(page, oneTime, fresh); await page.getByTestId('password-submit').click(); };

    // (a) 409 → 重新讀取一次；這次 /me 被換成「版本 +41」，下一次送出必須帶這個新版本
    await stageChange(CONFLICT);
    await page.route('**/api/v1/me', (route) => route.fulfill(json({ ...realMe, version: realMe.version + 41 })), { times: 1 });
    let readsBefore = meReads;
    await submitGate();
    await expect(page.getByTestId('password-error')).toHaveText('帳號資料已被別人更新，已重新讀取。請再輸入一次。');
    await expectCleared(page);
    expect(meReads - readsBefore, 'the account is read again exactly once').toBe(1);
    expect(sent[0], 'the form sends the version from GET /me and the two passwords, nothing else')
      .toEqual({ keys: ['current_password', 'expected_version', 'new_password'], version: realMe.version });

    // (b) 再送一次：帶的是剛剛重讀到的版本（不是舊的）；伺服器再回 409，這次重讀到真的版本
    await stageChange(CONFLICT);
    await submitGate();
    await expect(page.getByTestId('password-error')).toHaveText('帳號資料已被別人更新，已重新讀取。請再輸入一次。');
    expect(sent[1].version, 'the next request carries exactly the version that was read again').toBe(realMe.version + 41);

    // (c) FIX-W4-4：409 之後重讀失敗 → 不說「已重新讀取」，不能再送，只能先重新讀取
    await stageChange(CONFLICT);
    await page.route('**/api/v1/me', (route) => route.fulfill(json({ code: 'internal', message: 'boom' }, 500)), { times: 1 });
    await submitGate();
    await expect(page.getByTestId('password-error')).toContainText('重新讀取失敗');
    await expect(page.getByTestId('password-error')).not.toContainText('已重新讀取');
    await expectCleared(page);
    await expect(page.getByTestId('password-submit'), 'nothing can be sent with the stale version').toBeDisabled();
    await expect(page.getByTestId('password-current')).toBeDisabled();
    await expect(page.getByTestId('password-reread')).toHaveText('重新讀取');
    await page.getByTestId('password-reread').click();
    await expect(page.getByTestId('password-error')).toHaveText('帳號資料已被別人更新，已重新讀取。請再輸入一次。');
    await expect(page.getByTestId('password-submit')).toBeEnabled();
    await expect(page.getByTestId('password-reread')).toHaveCount(0);

    // (d) FIX-W4-6：改密碼的回應遺失，/me 也還連不上 → 結果未確認；連線恢復後「重新確認」，這個帳號其實沒有變更
    await stageChange('lost');
    await page.route('**/api/v1/me', (route) => route.abort('failed'), { times: 1 });
    await submitGate();
    await expect(page.getByTestId('password-error')).toContainText('無法確認密碼是否已變更');
    await expect(page.getByTestId('password-submit')).toBeDisabled();
    await expect(page.getByTestId('password-reread')).toHaveText('重新確認');
    await page.getByTestId('password-reread').click();
    await expect(page.getByTestId('password-error')).toHaveText('已向伺服器確認：密碼沒有變更。請再輸入一次。');
    await expect(page.getByTestId('password-submit')).toBeEnabled();
    expect(sent[3].version, 'after the checks the real version is used again').toBe(realMe.version);
    await expect(gate, 'still gated').toBeVisible();

    // 用鍵盤完成：Tab 走過三個欄位，Enter 送出
    await page.getByTestId('password-current').focus();
    await typeKeys(page, oneTime);
    await page.keyboard.press('Tab');
    await typeKeys(page, fresh);
    await page.keyboard.press('Tab');
    await typeKeys(page, fresh);
    await page.keyboard.press('Enter');
    await expect(gate, 'the form is gone after the change').toHaveCount(0);
    await expect(page, 'back on the page the login was going to').toHaveURL(`${engineUrl()}/tasks`);
    const me = await page.request.get(`${engineUrl()}/api/v1/me`);
    expect((await me.json()).must_change_password).toBe(false);
    // 在頁面裡先變成布林值：失敗報告裡不會有密碼，也不會有儲存的內容
    const leaked = await page.evaluate((secrets) => {
      const hay = JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }) + window.location.href + document.cookie;
      return secrets.some((s) => hay.includes(s));
    }, [fresh, oneTime]);
    expect(leaked, 'no password (new or one-time) in storage, in a readable cookie or in the address').toBe(false);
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
    // FIX-W4-3：登出的請求沒有送達 → 留在原頁並告警，工作階段仍然有效；再按一次才真的登出
    const here = page.url();
    await page.route('**/api/v1/auth/logout', (route) => route.abort('failed'), { times: 1 });
    await page.getByTestId('password-logout').click();
    await expect(page.getByTestId('password-logout-error')).toContainText('登出沒有成功');
    await expect(page.getByTestId('password-logout-error')).toContainText('再按一次');
    expect(page.url(), 'the login page is not shown while the session is still valid').toBe(here);
    await expect(page.getByTestId('password-gate')).toBeVisible();
    expect((await page.request.get(`${engineUrl()}/api/v1/me`)).status(), 'the session is still valid').toBe(200);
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
