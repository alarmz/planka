// D7-105 登入後沒有任何專案權限的提示 (W4-4; ADR-0023 §2.2; RW4 的覆蓋缺口; extension case, not in the frozen catalog: dev regression).
// 共用的測試 stack 上沒有「剛用 AD 第一次登入、沒有任何專案」的帳號，也不能把 operator 的專案拿掉，所以 GET /me 的 auth_source
// 與 GET /projects 的清單由瀏覽器端換掉（其餘欄位用真的回應）；真的 AD 登入由 tests/integration_p2/test_ad_login.py 驗。
// Given operator 已登入；/projects 的回應被換成空清單，/me 的 auth_source 被換成 ad 或 local
// When 打開 /projects
// Then AD 帳號看到「你的公司帳號已可登入。」與「帳號已建立，但還沒有任何專案的權限，請聯絡管理員。」；本機帳號只看到後一句；
//      有專案時兩種帳號都不顯示這個提示
import type { Page } from '@playwright/test';
import { test, expect, checkpoint } from '../support/fixtures';
import { engineUrl, webLogin } from '../support/s1';

const json = (body: unknown) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
const NO_ACCESS = '帳號已建立，但還沒有任何專案的權限，請聯絡管理員。';
const AD_LINE = '你的公司帳號已可登入。';
const PROJECT = { id: '00000000-0000-4000-8000-0000000d7105', name: 'D7-105 範例專案', counts: {}, last_updated: '2026-12-26T00:00:00Z' };

/** Open /projects as an account of this source with these projects. */
async function open(page: Page, me: Record<string, unknown>, source: 'ad' | 'local', projects: unknown[]) {
  await page.unroute('**/api/v1/me');
  await page.unroute('**/api/v1/projects');
  await page.route('**/api/v1/me', (route) => route.fulfill(json({ ...me, auth_source: source })));
  await page.route('**/api/v1/projects', (route) => route.fulfill(json({ items: projects })));
  await page.goto(`${engineUrl()}/projects`);
}

test('D7-105 | 沒有專案權限的提示：AD 帳號多一句；有專案時不顯示', {
  annotation: [{ type: 'case_id', description: 'D7-105' }, { type: 'requirement_id', description: 'W4-4' }],
}, async ({ page }, info) => {
  await webLogin(page, 'operator');
  const me = await (await page.request.get(`${engineUrl()}/api/v1/me`)).json() as Record<string, unknown>;
  const hint = page.getByTestId('no-access-hint');

  // AD 帳號、沒有專案
  await open(page, me, 'ad', []);
  await expect(hint).toBeVisible();
  await expect(hint).toHaveAttribute('data-auth-source', 'ad');
  await expect(hint.locator('p')).toHaveText([AD_LINE, NO_ACCESS]);
  await expect(page.getByTestId('project-row')).toHaveCount(0);
  await checkpoint(page, info, '01-ad-no-project');

  // 本機帳號、沒有專案：只有一句，不提公司帳號
  await open(page, me, 'local', []);
  await expect(hint).toBeVisible();
  await expect(hint).toHaveAttribute('data-auth-source', 'local');
  await expect(hint.locator('p')).toHaveText([NO_ACCESS]);
  await expect(hint).not.toContainText('公司帳號');
  await checkpoint(page, info, '02-local-no-project');

  // 反例：有專案時，兩種帳號都不顯示
  for (const source of ['ad', 'local'] as const) {
    await open(page, me, source, [PROJECT]);
    await expect(page.getByTestId('project-row')).toHaveCount(1);
    await expect(hint, `${source}: no hint when there is a project`).toHaveCount(0);
  }

  await page.setViewportSize({ width: 1024, height: 900 });
  await open(page, me, 'ad', []);
  await expect(hint).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'no horizontal page scroll @1024')
    .toBeLessThanOrEqual(0);
});
