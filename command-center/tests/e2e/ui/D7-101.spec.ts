// D7-101 登入頁的訊息與登入後的落點 (W4-1, W4-2; ADR-0023 §2.1; extension case, not in the frozen catalog: dev regression).
// Given Command Center 的登入頁；operator 是一個本機帳號
// When 用錯的密碼登入已存在的帳號；用任何密碼登入不存在的帳號；再用正確的密碼登入，網址帶 next
// Then 兩種失敗顯示同一句「帳號或密碼錯誤。」，密碼欄被清空、帳號欄保留；說明文字同時提到本機帳號與公司帳號（AD）；
//      next 是站內路徑時回到那一頁，next 指向站外（//host、/\host）時一律到 /projects
import { randomBytes } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { test, expect, checkpoint } from '../support/fixtures';
import { engineUrl, s1Env } from '../support/s1';

/** Type a secret. A failure is thrown again without Playwright's call log, which quotes the value that was being typed. */
async function typeSecret(field: Locator, value: string) {
  try { await field.fill(value); } catch { throw new Error('could not fill a password field (value withheld)'); }
}
/** Whether a field is empty, as a boolean: a failed assertion must not print what a password field holds. */
const isEmpty = (field: Locator) => field.evaluate((el: HTMLInputElement) => el.value === '');

/** Fill the real login form. The password is never part of an assertion message. */
async function submitLogin(page: Page, username: string, password: string) {
  const form = page.getByTestId('login-form');
  await form.locator('input[name=username]').fill(username);
  await typeSecret(form.locator('input[name=password]'), password);   // secret-safe
  await form.getByRole('button', { name: '登入' }).click();
}

test('D7-101 | 登入失敗的訊息相同；next 只接受站內路徑', {
  annotation: [{ type: 'case_id', description: 'D7-101' }, { type: 'requirement_id', description: 'W4-1' }, { type: 'requirement_id', description: 'W4-2' }],
}, async ({ page, consoleGuard }, info) => {
  consoleGuard.allow(/status of 401 \(Unauthorized\)/, 'the wrong passwords this test types');
  const env = s1Env();
  const wrong = randomBytes(18).toString('base64url');
  // 每次用不同的名稱，不會把共用帳號的登入次數用完 (the limiter counts per account name)
  const nobody = `d7-101-nobody-${randomBytes(4).toString('hex')}`;

  await page.goto(`${engineUrl()}/login`);
  const form = page.getByTestId('login-form');
  await expect(form).toBeVisible();
  await expect(page.getByTestId('login-help')).toContainText('本機帳號');
  await expect(page.getByTestId('login-help')).toContainText('若管理員已啟用公司帳號（AD）登入');
  await expect(page.getByTestId('login-error')).toHaveCount(0);

  // 不存在的帳號
  await submitLogin(page, nobody, wrong);
  await expect(page.getByTestId('login-error')).toHaveText('帳號或密碼錯誤。');
  await expect.poll(() => isEmpty(form.getByTestId('login-password')), 'a refused password does not stay in the page').toBe(true);
  await expect(form.locator('input[name=username]'), 'the account name stays').toHaveValue(nobody);
  await expect(page).toHaveURL(/\/login$/);

  // 存在的帳號、錯的密碼：同一句
  await submitLogin(page, env.CC_OPERATOR_USERNAME, wrong);
  await expect(page.getByTestId('login-error')).toHaveText('帳號或密碼錯誤。');
  await expect.poll(() => isEmpty(form.getByTestId('login-password')), 'emptied again').toBe(true);
  await expect(form.getByTestId('login-password'), 'ready for the next try').toBeFocused();
  await checkpoint(page, info, '01-refused');

  // next 指向站外 → /projects
  for (const next of ['//evil.example.invalid/', '/\\evil.example.invalid', 'https://evil.example.invalid/']) {
    await page.context().clearCookies();
    await page.goto(`${engineUrl()}/login?next=${encodeURIComponent(next)}`);
    await submitLogin(page, env.CC_OPERATOR_USERNAME, env.CC_OPERATOR_PASSWORD);
    await expect(page, `next=${next} stays on this site`).toHaveURL(`${engineUrl()}/projects`);
  }

  // next 是站內路徑 → 那一頁
  await page.context().clearCookies();
  await page.goto(`${engineUrl()}/login?next=${encodeURIComponent('/tasks?state=RUNNING')}`);
  await submitLogin(page, env.CC_OPERATOR_USERNAME, env.CC_OPERATOR_PASSWORD);
  await expect(page).toHaveURL(`${engineUrl()}/tasks?state=RUNNING`);
  await checkpoint(page, info, '02-landed');
});

test('D7-101b | 連不上伺服器與次數過多各有自己的訊息', {
  annotation: [{ type: 'case_id', description: 'D7-101b' }, { type: 'requirement_id', description: 'W4-1' }],
}, async ({ page, consoleGuard }) => {
  consoleGuard.allow(/status of (401|429|503) /, 'the answers this test stages for the login request');
  consoleGuard.allow(/net::ERR_CONNECTION_REFUSED/, 'the staged unreachable server');
  // 這兩種狀況不在真的 stack 上製造（會影響其他案例的登入次數），改由瀏覽器端攔截 POST /auth/login 的回應
  const wrong = randomBytes(18).toString('base64url');
  const name = `d7-101-${randomBytes(4).toString('hex')}`;
  await page.goto(`${engineUrl()}/login`);

  await page.route('**/api/v1/auth/login', (route) => route.fulfill({ status: 429, contentType: 'application/json',
    body: JSON.stringify({ code: 'rate_limited', message: 'too many login attempts; retry later' }) }));
  await submitLogin(page, name, wrong);
  await expect(page.getByTestId('login-error')).toHaveText('嘗試次數過多，請稍後再試。');
  await page.unroute('**/api/v1/auth/login');

  await page.route('**/api/v1/auth/login', (route) => route.fulfill({ status: 503, contentType: 'application/json',
    body: JSON.stringify({ code: 'ad_unavailable', message: 'AD cannot be reached right now; try again later' }) }));
  await submitLogin(page, name, wrong);
  await expect(page.getByTestId('login-error')).toHaveText('公司帳號（AD）目前無法連線，請稍後再試；本機帳號不受影響。');
  await page.unroute('**/api/v1/auth/login');

  await page.route('**/api/v1/auth/login', (route) => route.abort('connectionrefused'));
  await submitLogin(page, name, wrong);
  await expect(page.getByTestId('login-error')).toHaveText('無法連線到伺服器。');
  await expect(page.getByTestId('login-form').getByRole('button', { name: '登入' }), 'the form can be used again').toBeEnabled();
  await page.unroute('**/api/v1/auth/login');

  // FIX-W4-11：反向代理的來源設定不符（403 cross_origin）不說成帳號或密碼錯誤
  consoleGuard.allow(/status of 403 \(Forbidden\)/, 'the staged cross-origin refusal');
  await page.route('**/api/v1/auth/login', (route) => route.fulfill({ status: 403, contentType: 'application/json',
    body: JSON.stringify({ code: 'cross_origin', message: 'cross-origin write refused' }) }));
  await submitLogin(page, name, wrong);
  await expect(page.getByTestId('login-error')).toContainText('網站來源設定不符');
  await expect(page.getByTestId('login-error')).not.toContainText('帳號或密碼錯誤');
});

test('D7-101c | 登入請求還沒回來時：密碼欄已清空、欄位與按鈕停用、不會送第二次', {
  annotation: [{ type: 'case_id', description: 'D7-101c' }, { type: 'requirement_id', description: 'FIX-W4-2' }],
}, async ({ page, consoleGuard }) => {
  consoleGuard.allow(/status of 401 \(Unauthorized\)/, 'the refusal this test stages after holding the login request');
  // 回應由瀏覽器端攔住再放行：真的 stack 上無法讓登入慢到可以觀察
  const wrong = randomBytes(18).toString('base64url');
  const name = `d7-101-${randomBytes(4).toString('hex')}`;
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let posts = 0;
  await page.route('**/api/v1/auth/login', async (route) => {
    posts += 1;
    await held;
    await route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ code: 'unauthenticated', message: 'invalid username or password' }) });
  });
  await page.goto(`${engineUrl()}/login`);
  const form = page.getByTestId('login-form');
  await submitLogin(page, name, wrong);

  // 等待中
  await expect(form.getByTestId('login-submit')).toBeDisabled();
  await expect(form.getByTestId('login-submit')).toHaveText('登入中…');
  await expect(form.getByTestId('login-username')).toBeDisabled();
  await expect(form.getByTestId('login-password')).toBeDisabled();
  expect(await isEmpty(form.getByTestId('login-password')), 'the password is not in the page while the request is under way').toBe(true);
  await form.getByTestId('login-submit').click({ force: true });   // a second press does nothing
  expect(posts, 'one login request').toBe(1);

  release();
  await expect(page.getByTestId('login-error')).toHaveText('帳號或密碼錯誤。');
  await expect(form.getByTestId('login-password'), 'enabled again, with the focus').toBeFocused();
  await expect(form.getByTestId('login-username'), 'the account name stays').toHaveValue(name);
  expect(await isEmpty(form.getByTestId('login-password'))).toBe(true);
  expect(posts, 'still one').toBe(1);
});
