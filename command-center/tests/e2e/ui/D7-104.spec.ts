// D7-104 登入設定頁在各種狀態下的畫面 (W4-5, W4-6, W4-7; ADR-0023 §2.4; extension case: dev regression).
// 這些狀態（密碼檔權限不對、搜尋被截斷、逾時、AD 沒有啟用、Engine 連不上）在共用的測試 stack 上製造會影響其他案例，
// 所以 GET /settings/auth 與 POST /settings/auth/test 的回應由瀏覽器端攔截；真的端點由 D7-103 與
// tests/integration_p2/test_ad_login.py 驗。範例只用保留的名稱（ldap.example.invalid）。
// Given operator 已登入；/settings/auth 的回應被換成指定的內容
// When 打開 /settings/auth；按「測試連線」
// Then 密碼檔狀態不對時顯示處理方式；每一步的失敗原因是中文（含 timeout、incomplete）；AD 沒有啟用時顯示「目前只使用本機帳號」
//      且沒有測試連線；讀取失敗時顯示錯誤與「重新讀取」，按了會再讀一次
import type { Page } from '@playwright/test';
import { test, expect, checkpoint } from '../support/fixtures';
import { engineUrl, webLogin } from '../support/s1';

const HOST = 'ldap.example.invalid';
const json = (body: unknown, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
const settings = (page: Page, body: unknown, status = 200) => page.route('**/api/v1/settings/auth', (route) => route.fulfill(json(body, status)));
const steps = (tls: [string, string], bind: [string, string], search: [string, string]) =>
  [['tls', ...tls], ['bind', ...bind], ['search', ...search]].map(([step, result, detail]) => ({ step, result, detail }));

test('D7-104 | 設定頁的狀態：密碼檔不對、步驟失敗原因、AD 未啟用、讀取失敗', {
  annotation: [{ type: 'case_id', description: 'D7-104' }, { type: 'requirement_id', description: 'W4-5' }, { type: 'requirement_id', description: 'W4-6' },
    { type: 'requirement_id', description: 'W4-7' }],
}, async ({ page, consoleGuard }, info) => {
  consoleGuard.allow(/status of 500 \(Internal Server Error\)/, 'the staged read failure of the settings');
  consoleGuard.allow(/status of 403 \(Forbidden\)/, 'the operator identity is no user administrator: a read that is not staged is refused');
  await webLogin(page, 'operator');

  // 1. 啟用、密碼檔權限不對、憑證取不到
  await settings(page, { enabled: true, host: HOST, certificate_expires_at: null, bind_password: 'bad_mode' });
  await page.goto(`${engineUrl()}/settings/auth`);
  await expect(page.getByTestId('auth-settings')).toHaveAttribute('data-enabled', 'true');
  await expect(page.getByTestId('auth-host')).toHaveText(HOST);
  await expect(page.getByTestId('auth-bind-password')).toHaveAttribute('data-state', 'bad_mode');
  await expect(page.getByTestId('auth-bind-password')).toContainText('權限不對');
  await expect(page.getByTestId('auth-bind-remedy')).toContainText('chmod');
  await expect(page.getByTestId('auth-cert')).toHaveAttribute('data-level', 'unknown');
  await expect(page.getByTestId('auth-cert')).toContainText('無法取得');
  await expect(page.getByTestId('auth-readonly-note')).toContainText('這些設定由伺服器的環境與檔案決定，這裡不能修改');
  await expect(page.getByTestId('auth-unreported'), 'settings the API does not report are named').toContainText('Base DN');
  await checkpoint(page, info, '01-bad-mode');

  // 2. 測試連線：依序換三種回應
  const answers = [
    { ok: false, steps: steps(['pass', ''], ['fail', 'bind_password_bad_mode'], ['skipped', '']) },
    { ok: false, steps: steps(['pass', ''], ['pass', ''], ['fail', 'incomplete']) },
    { ok: false, steps: steps(['fail', 'timeout'], ['skipped', ''], ['skipped', '']) },
  ];
  const sent: unknown[] = [];
  await page.route('**/api/v1/settings/auth/test', async (route) => {
    sent.push(route.request().postDataJSON());
    await route.fulfill(json(answers[sent.length - 1]));
  });
  const step = (name: string) => page.locator(`[data-testid="auth-test-step"][data-step="${name}"]`);
  const run = async () => { await page.getByTestId('auth-test-username').fill('  alice  '); await page.getByTestId('auth-test-submit').click(); };

  await run();
  await expect(step('tls')).toHaveAttribute('data-result', 'pass');
  await expect(step('bind')).toHaveAttribute('data-result', 'fail');
  await expect(step('bind').getByTestId('auth-test-reason')).toContainText('密碼檔權限不對');
  await expect(step('search')).toHaveAttribute('data-result', 'skipped');
  await expect(step('search')).toContainText('未執行');
  expect(sent[0], 'spaces around the name are not sent; no password field exists').toEqual({ username: 'alice' });

  await run();
  await expect(step('search')).toHaveAttribute('data-detail', 'incomplete');
  await expect(step('search').getByTestId('auth-test-reason')).toContainText('截斷');
  await checkpoint(page, info, '02-incomplete');

  await run();
  await expect(step('tls')).toHaveAttribute('data-detail', 'timeout');
  await expect(step('tls').getByTestId('auth-test-reason')).toContainText('時限');
  await expect(page.getByTestId('auth-test-summary')).toHaveAttribute('data-ok', 'false');

  // 3. AD 沒有啟用
  await page.unroute('**/api/v1/settings/auth');
  await settings(page, { enabled: false, host: null, certificate_expires_at: null, bind_password: 'missing' });
  await page.getByTestId('auth-reload').click();
  await expect(page.getByTestId('auth-settings')).toHaveAttribute('data-enabled', 'false');
  await expect(page.getByTestId('auth-settings')).toContainText('目前只使用本機帳號');
  await expect(page.getByTestId('auth-enable-help')).toContainText('docs/adr/ADR-0023-ad-login-ldaps.md');
  await expect(page.getByTestId('auth-test')).toHaveCount(0);
  await expect(page.getByTestId('auth-bind-remedy'), 'a missing file is not an error while AD is off').toHaveCount(0);
  await checkpoint(page, info, '03-local-only');
  await page.setViewportSize({ width: 1024, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'no horizontal page scroll @1024')
    .toBeLessThanOrEqual(0);

  // 4. 讀取失敗 → 錯誤與「重新讀取」；再讀一次成功
  await page.unroute('**/api/v1/settings/auth');
  await settings(page, { code: 'internal', message: 'boom' }, 500);
  await page.goto(`${engineUrl()}/settings/auth`);
  await expect(page.getByTestId('error-banner')).toHaveText('讀取登入設定失敗（internal）。');
  await expect(page.getByTestId('auth-settings')).toHaveCount(0);
  await page.unroute('**/api/v1/settings/auth');
  await settings(page, { enabled: true, host: HOST, certificate_expires_at: new Date(Date.now() + 400 * 86_400_000).toISOString(), bind_password: 'present' });
  await page.getByTestId('auth-reload').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('auth-settings')).toHaveAttribute('data-enabled', 'true');
  await expect(page.getByTestId('auth-cert')).toHaveAttribute('data-level', 'ok');
  await expect(page.getByTestId('auth-bind-remedy')).toHaveCount(0);

  // 5. 沒有權限（403）→ 無權限的說明，不是空白
  await page.unroute('**/api/v1/settings/auth');
  await settings(page, { code: 'forbidden', message: 'user_admin role required' }, 403);
  await page.goto(`${engineUrl()}/settings/auth`);
  await expect(page.getByTestId('error-banner')).toBeVisible();
  await expect(page.getByTestId('auth-settings')).toHaveCount(0);
  await expect(page.getByTestId('auth-test')).toHaveCount(0);
});
