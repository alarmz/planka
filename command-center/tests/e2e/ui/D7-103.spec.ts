// D7-103 登入設定頁：誰看得到、顯示什麼、測試連線 (W4-5, W4-6, W4-7; ADR-0023 §2.4, D7-006; extension case: dev regression).
// Given operator 有 user_admin；viewer 沒有。測試 stack 的 AD（測試 LDAP，scripts/ldap-up.sh）可能有開也可能沒開
// When viewer 直接開 /settings/auth；operator 從選單「登入設定」進去；AD 有開時輸入一個帳號名稱按「測試連線」
// Then viewer 沒有選單項目，直接開網址顯示無權限而不是空白；operator 看到的內容與 GET /settings/auth 一致、沒有任何輸入設定的欄位、
//      講明「這裡不能修改」；AD 有開時三個步驟各有結果，查不到的帳號在「搜尋」那一步失敗並有中文原因；
//      AD 沒開時顯示「目前只使用本機帳號」而且沒有測試連線；頁面內容不含任何密碼
import type { APIRequestContext } from '@playwright/test';
import { test, expect, checkpoint } from '../support/fixtures';
import { EngineApi, engineAdmin, engineLogin, engineUrl, s1Env, webLogin } from '../support/s1';

type Settings = { enabled: boolean; host: string | null; certificate_expires_at: string | null; bind_password: string };
const STATE_LABEL: Record<string, string> = { present: '已設定', missing: '缺少', bad_mode: '權限不對' };

// helper not in tests/e2e/support (P2-WEB-CONTRACT §1.4): operator with `user_admin`; `added` = this call granted it
async function asUserAdmin(request: APIRequestContext): Promise<{ api: EngineApi; added: boolean }> {
  const before = await (await engineLogin(request, 'operator')).ok<{ roles: string[] }>('/me');
  const added = !before.roles.includes('user_admin');
  if (added) engineAdmin('grant', '--username', s1Env().CC_OPERATOR_USERNAME, '--role', 'user_admin');
  return { api: await engineLogin(request, 'operator'), added };
}

test('D7-103 | 登入設定頁：限 user_admin、唯讀、測試連線逐步顯示', {
  annotation: [{ type: 'case_id', description: 'D7-103' }, { type: 'requirement_id', description: 'W4-5' }, { type: 'requirement_id', description: 'W4-6' },
    { type: 'requirement_id', description: 'W4-7' }],
}, async ({ page, browser, playwright }, info) => {
  const adminCtx = await playwright.request.newContext();
  const admin = await asUserAdmin(adminCtx);
  try {
    // 沒有 user_admin 的人：沒有入口，直接開網址是無權限
    const viewerPage = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
    await webLogin(viewerPage, 'viewer');
    await expect(viewerPage.getByTestId('nav-auth')).toHaveCount(0);
    await viewerPage.goto(`${engineUrl()}/settings/auth`);
    await expect(viewerPage.getByTestId('auth-settings-page')).toBeVisible();
    await expect(viewerPage.getByTestId('error-banner')).toBeVisible();
    await expect(viewerPage.getByTestId('auth-settings')).toHaveCount(0);
    await expect(viewerPage.getByTestId('auth-test')).toHaveCount(0);
    await viewerPage.close();

    const api = await admin.api.ok<Settings>('/settings/auth');
    // 這個 stack 走的是哪一支（AD 有開／沒開）寫進報告；另一支的畫面由 D7-104 以固定的回應驗
    info.annotations.push({ type: 'ad_branch', description: api.enabled ? 'enabled' : 'disabled' });
    await webLogin(page, 'operator');
    await page.getByTestId('nav-auth').click();
    await expect(page).toHaveURL(`${engineUrl()}/settings/auth`);
    const card = page.getByTestId('auth-settings');
    await expect(card).toBeVisible({ timeout: 20_000 });   // the Engine asks the directory once: up to the AD timeout
    await expect(card).toHaveAttribute('data-enabled', String(api.enabled));
    await expect(card).toContainText('這裡不能修改');
    await expect(card.locator('input, textarea, select'), 'read-only: nothing to type a setting into').toHaveCount(0);
    await expect(page.getByTestId('auth-bind-password')).toHaveAttribute('data-state', api.bind_password);
    await expect(page.getByTestId('auth-bind-password')).toContainText(STATE_LABEL[api.bind_password]);
    await expect(page.locator('input[type=password]'), 'the page never asks for a password').toHaveCount(0);
    // FIX-W4-5（ADR-0023 §2.4）：只顯示是否啟用、主機、憑證到期日、密碼檔狀態
    for (const gone of ['連接埠', 'Base DN', '查詢帳號 DN', '使用者篩選', 'CA 憑證檔']) await expect(card, `${gone} is not a row of this page`).not.toContainText(gone);
    await expect(page.getByTestId('auth-unreported')).toHaveCount(0);

    if (!api.enabled) {
      // W4-7
      await expect(card).toContainText('目前只使用本機帳號');
      await expect(page.getByTestId('auth-enable-help')).toContainText('docs/adr/ADR-0023-ad-login-ldaps.md');
      await expect(page.getByTestId('auth-test')).toHaveCount(0);
      await checkpoint(page, info, '01-local-only');
    } else {
      // W4-5
      await expect(page.getByTestId('auth-host')).toHaveText(api.host as string);
      await expect(page.getByTestId('auth-cert')).toHaveAttribute('data-level', api.certificate_expires_at ? /ok|warn|bad/ : 'unknown');
      // 到期日與 API 回的是同一個值（不只是等級對）；等級也照同一個日期算
      await expect(page.getByTestId('auth-cert')).toHaveAttribute('data-expires', api.certificate_expires_at ?? '');
      if (api.certificate_expires_at) {
        const days = (Date.parse(api.certificate_expires_at) - Date.now()) / 86_400_000;
        const level = days < 0 ? 'bad' : days > 31 ? 'ok' : days < 30 ? 'warn' : /ok|warn/;   // within a day of the 30-day line: either
        await expect(page.getByTestId('auth-cert')).toHaveAttribute('data-level', level);
      }
      if (api.bind_password !== 'present') await expect(page.getByTestId('auth-bind-remedy')).toBeVisible();
      await checkpoint(page, info, '01-settings');

      // W4-6：沒填帳號 → 提示，不送出
      await page.getByTestId('auth-test-submit').click();
      await expect(page.getByTestId('auth-test-error')).toHaveText('請輸入要查的帳號名稱。');

      // 查不到的帳號：用鍵盤送出；畫面上的每一步與 API 回的一致
      const nobody = `d7-103-nobody-${Date.now()}`;
      await page.getByTestId('auth-test-username').fill(nobody);
      const answered = page.waitForResponse((r) => r.url().endsWith('/api/v1/settings/auth/test') && r.request().method() === 'POST');
      await page.keyboard.press('Enter');
      const response = await answered;
      expect(response.request().postDataJSON(), 'an account name and nothing else').toEqual({ username: nobody });
      const body = await response.json() as { ok: boolean; steps: { step: string; result: string; detail: string }[] };
      const result = page.getByTestId('auth-test-result');
      await expect(result).toHaveAttribute('data-ok', String(body.ok));
      await expect(page.getByTestId('auth-test-step')).toHaveCount(3);
      for (const s of body.steps) {
        const row = page.locator(`[data-testid="auth-test-step"][data-step="${s.step}"]`);
        await expect(row).toHaveAttribute('data-result', s.result);
        await expect(row).toHaveAttribute('data-detail', s.detail);
        if (s.result === 'fail') await expect(row.getByTestId('auth-test-reason'), 'a failed step says why, in Chinese').toHaveText(/[一-鿿]/);
      }
      if (body.steps.every((s) => s.step === 'search' || s.result === 'pass')) {
        const search = page.locator('[data-testid="auth-test-step"][data-step="search"]');
        await expect(search).toHaveAttribute('data-result', 'fail');
        await expect(search).toHaveAttribute('data-detail', 'not_found');
        await expect(search.getByTestId('auth-test-reason')).toContainText('找不到這個帳號');
      }
      await expect(page.getByTestId('auth-test-summary')).toContainText('測試沒有通過');
      await checkpoint(page, info, '02-test-not-found');

      // 測試 LDAP 的假帳號 alice（deploy/s1/ldap/users.ldif）：三步都通過
      await page.getByTestId('auth-test-username').fill('alice');
      await page.getByTestId('auth-test-submit').click();
      await expect(page.getByTestId('auth-test-result')).toHaveAttribute('data-ok', 'true', { timeout: 20_000 });
      for (const step of ['tls', 'bind', 'search']) await expect(page.locator(`[data-testid="auth-test-step"][data-step="${step}"]`)).toHaveAttribute('data-result', 'pass');
      await expect(page.getByTestId('auth-test-summary')).toContainText('沒有驗證任何人的密碼');
      await checkpoint(page, info, '03-test-pass');
    }

    // D7-006：頁面上沒有任何已知的密碼
    const env = s1Env();
    const text = await page.locator('body').innerText();
    const secretKeys = Object.keys(env).filter((k) => /PASSWORD|SECRET|TOKEN/.test(k) && env[k].length >= 8);
    expect(secretKeys.length, 'the scan has known secrets to look for (it is not vacuous)').toBeGreaterThan(0);
    for (const key of secretKeys) {
      expect(text.includes(env[key]), `the page does not contain the value of ${key}`).toBe(false);
    }
    // 對照組：同一段文字、同一種比對，找得到一個已知不是機密的標記，證明這個檢查真的有在看頁面內容
    expect(text.includes('這裡不能修改'), 'the same scan finds a known, non-secret marker of this page').toBe(true);

    await page.setViewportSize({ width: 1024, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'no horizontal page scroll @1024')
      .toBeLessThanOrEqual(0);
  } finally {
    if (admin.added) engineAdmin('revoke', '--username', s1Env().CC_OPERATOR_USERNAME, '--role', 'user_admin');
    await adminCtx.dispose();
  }
});
