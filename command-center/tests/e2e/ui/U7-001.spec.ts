// Given 隔離環境的 owner 具 user_admin，viewer 無管理權，新建專案無預設授權。
// When 管理員建帳、加入 operator、停用、重設密碼，或 viewer 直接開管理頁。
// Then 新帳號可見專案、停用撤銷登入、一次性密碼不重現、viewer 被拒。
import { randomUUID } from 'node:crypto';
import { test, expect } from '../support/fixtures';
import { request as pwRequest } from '@playwright/test';
import { engineAdmin, engineLogin, engineUrl, s1Env, seedBoard, webLogin } from '../support/s1';
import { grant, userOf } from '../support/s3';

const cases = (id: string) => ({ annotation: [{ type: 'case_id', description: id }] });
// This suite handles live credentials. Never record form payloads or the one-time dialog.
test.use({ trace: 'off', video: 'off', screenshot: 'off' });
// The Given: the stack's owner identity administers users (the stack bootstrap gives nobody this role).
// Taken back afterwards when this run added it: other suites assume the owner identity is not a user administrator.
let addedRole = false;
test.beforeAll(async () => {
  const me = await (await engineLogin(await pwRequest.newContext(), 'owner')).ok<{ roles: string[] }>('/me');
  addedRole = !me.roles.includes('user_admin');
  if (addedRole) engineAdmin('grant', '--username', s1Env().CC_OWNER_USERNAME, '--role', 'user_admin');
});
test.afterAll(() => { if (addedRole) engineAdmin('revoke', '--username', s1Env().CC_OWNER_USERNAME, '--role', 'user_admin'); });
test('U7-001 | 建帳、授權與停用', cases('U7-001'), async ({ page, request, browser, consoleGuard }) => {
  consoleGuard.allow(/status of 409 \(Conflict\)/, 'the second tab changes the member first: the stale write is refused on purpose');
  const { projectId } = await seedBoard(request, 'U7-001-' + Date.now());
  grant('owner', projectId);
  const name = 'u7-' + randomUUID();
  const password = randomUUID();
  await webLogin(page, 'owner');
  await page.goto(engineUrl() + '/settings/users');
  await page.getByTestId('new-username').fill(name);
  await page.getByTestId('new-display').fill('測試成員');
  await page.getByTestId('new-password').fill(password);
  await page.getByTestId('create-user').click();
  await expect(page.getByTestId('new-password')).toHaveValue('');
  const row = page.getByTestId('user-row').filter({ hasText: name });
  await expect(row).toBeVisible();
  // FIX-W7 minor-1 重複帳號重讀後，保留非密碼欄位。
  consoleGuard.allow(/status of 409 \(Conflict\)/, 'duplicate account is intentionally rejected');
  await page.getByTestId('new-username').fill(name);
  await page.getByTestId('new-display').fill('重複測試');
  await page.getByTestId('new-email').fill('duplicate@example.org');
  await page.getByTestId('new-password').fill(randomUUID());
  await page.getByTestId('create-user').click();
  await expect(page.getByTestId('error-banner')).toContainText('帳號已存在');
  await expect(row).toBeVisible();
  await expect(page.getByTestId('new-username')).toHaveValue(name);
  await expect(page.getByTestId('new-display')).toHaveValue('重複測試');
  await expect(page.getByTestId('new-email')).toHaveValue('duplicate@example.org');
  expect(await page.getByTestId('new-password').evaluate(el => (el as HTMLInputElement).value.length)).toBe(0);
  // FIX-W7 minor-2 取消授權後仍未勾選。
  await row.getByTestId('roles').click();
  const admin = row.getByTestId('role-user_admin');
  let prompt = '';
  page.once('dialog', async dialog => {
    prompt = dialog.message();
    await dialog.dismiss();
  });
  await admin.click();
  expect(prompt).toContain(name);
  expect(prompt).toContain('管理帳號');
  await expect(admin).not.toBeChecked();
  await row.getByTestId('roles').click();
  await page.setViewportSize({ width: 1024, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await page.goto(engineUrl() + '/projects/' + projectId + '/members');
  await page.getByTestId('lookup-name').fill(name);
  await page.getByTestId('lookup').click();
  await page.getByTestId('add-role').selectOption('operator');
  await page.getByTestId('add-member').click();
  await expect(page.getByTestId('member-row').filter({ hasText: name })).toBeVisible();
  // W7-8 A second tab changes the same target before the original tab removes it.
  const second = await page.context().newPage();
  await second.goto(page.url());
  const secondRow = second.getByTestId('member-row').filter({ hasText: name });
  second.once('dialog', d => d.accept());
  await secondRow.getByTestId('member-role').selectOption('owner');
  await expect(secondRow).toHaveAttribute('data-state', 'owner');
  page.once('dialog', d => d.accept());
  const current = page.getByTestId('member-row').filter({ hasText: name });
  await current.getByTestId('remove-member').click();
  await expect(page.getByTestId('error-banner')).toContainText('資料已被別人更新');
  await expect(current).toHaveAttribute('data-state', 'owner');
  await second.close();
  page.once('dialog', d => d.accept());
  await current.getByTestId('member-role').selectOption('operator');
  await expect(current).toHaveAttribute('data-state', 'operator');
  const other = await browser.newPage();
  try {
    await other.goto(engineUrl() + '/login');
    const form = other.getByTestId('login-form');
    await form.getByRole('textbox').first().fill(name);
    await form.locator('input[type=password]').fill(password);
    await form.getByRole('button').first().click();
    await expect(other).not.toHaveURL(/\/login/);
    await other.goto(engineUrl() + '/projects');
    await expect(other.locator('[data-project-id="' + projectId + '"]')).toBeVisible();
    await page.goto(engineUrl() + '/settings/users');
    await page.getByTestId('users-query').fill(name);
    await page.getByTestId('users-search').click();
    page.once('dialog', d => d.accept());
    await row.getByTestId('toggle-user').click();
    await expect(row).toHaveAttribute('data-state', 'disabled');
    expect((await other.request.get(engineUrl() + '/api/v1/me')).status()).toBe(401);
  } finally { await other.close(); }
});

test('U7-002 | 非管理員無入口且直接開啟被拒', cases('U7-002'), async ({ page }) => {
  await webLogin(page, 'viewer');
  await page.goto(engineUrl() + '/settings/users');
  await expect(page.getByTestId('error-banner')).toContainText('權限');
  await expect(page.getByTestId('error-banner')).toContainText('使用者管理員（user_admin）權限');
  await expect(page.getByTestId('nav-users')).toHaveCount(0);
  await expect(page.getByTestId('create-user')).toHaveCount(0);
});

test('U7-003 | 重設密碼僅展示一次', cases('U7-003'), async ({ page }) => {
  await webLogin(page, 'owner');
  await page.goto(engineUrl() + '/settings/users');
  const name = 'reset-' + randomUUID();
  await page.getByTestId('new-username').fill(name);
  await page.getByTestId('new-display').fill('重設測試');
  await page.getByTestId('new-password').fill(randomUUID());
  await page.getByTestId('create-user').click();
  page.once('dialog', d => d.accept());
  await page.getByTestId('user-row').filter({ hasText: name }).getByTestId('reset-user').click();
  await expect(page.getByTestId('temporary')).toBeVisible();
  expect(await page.getByTestId('temporary').evaluate(el => !!el.textContent?.trim())).toBe(true);
  await expect(page.getByTestId('copy-password')).toBeVisible();
  await expect(page.getByText(/離開後無法再看到/)).toBeVisible();
  await page.reload();
  await expect(page.getByTestId('create-user')).toBeVisible();
  await expect(page.getByTestId('temporary')).toHaveCount(0);
});

// Given 隔離堆疊沒有其他規則，When 建立規則並套用，Then 新舊專案均有授權且重複套用新增零筆。
test('U7-004 | 新專案預設授權、回填與移除規則', cases('U7-004'), async ({ page, request }) => {
  const old = await seedBoard(request, 'before-' + Date.now());
  await webLogin(page, 'owner');
  await page.goto(engineUrl() + '/settings/users');
  await expect(page.getByText('尚無預設授權規則。')).toBeVisible();
  const name = 'rule-' + randomUUID();
  await page.getByTestId('new-username').fill(name);
  await page.getByTestId('new-display').fill('授權測試');
  await page.getByTestId('new-password').fill(randomUUID());
  await page.getByTestId('create-user').click();
  await expect(page.getByTestId('user-row').filter({ hasText: name })).toBeVisible();
  await page.getByTestId('rule-user').selectOption({ label: name });
  await page.getByTestId('rule-role').selectOption('viewer');
  await page.getByTestId('add-rule').click();
  const rule = page.getByTestId('rule-row').filter({ hasText: name });
  await expect(rule).toBeVisible();
  const checkMember = async (id: string) => {
    const response = await page.request.get(engineUrl() + '/api/v1/projects/' + id + '/members?username=' + name);
    expect(response.status()).toBe(200);
    expect((await response.json()).items[0].role).toBe('viewer');
  };
  try {
    const next = await seedBoard(request, 'after-' + Date.now());
    await checkMember(next.projectId);
    for (const count of [/已新增 [1-9]\d* 筆專案授權/, /已新增 0 筆專案授權/]) {
      page.once('dialog', d => d.accept());
      await page.getByTestId('apply-rules').click();
      await expect(page.getByText(count)).toBeVisible();
    }
    await checkMember(old.projectId);
  } finally {
    page.once('dialog', d => d.accept());
    await rule.getByTestId('remove-rule').click();
    await expect(page.getByText('尚無預設授權規則。')).toBeVisible();
  }
  await checkMember(old.projectId);
  // 「套用到現有專案」 gave this account a grant on every project of the shared stack, and removing the rule keeps them (by
  // design): the account is closed so it is left on no project as a working member.
  engineAdmin('disable-user', '--username', name);
});

// FIX-W7 major-1 (b) Given viewer 與 owner，When viewer 開成員頁，Then 看到原因說明，沒有清單與寫入控制（ADR-0026 U7-002）。
test('U7-002 | 專案成員不是擁有者：成員頁說明原因，沒有清單與操作', cases('U7-002'), async ({ page, request, consoleGuard }) => {
  consoleGuard.allow(/Failed to load resource: .*status of 403\b/, 'U7-002 成員清單只給擁有者與使用者管理員（ADR-0026）');
  const { projectId } = await seedBoard(request, 'U7-viewer-' + Date.now());
  grant('owner', projectId);
  grant('viewer', projectId);
  await webLogin(page, 'viewer');
  await page.goto(engineUrl() + '/projects/' + projectId + '/members');
  await expect(page.getByTestId('members-denied')).toHaveText('只有這個專案的擁有者或使用者管理員可以查看與管理成員。');
  await expect(page.getByTestId('member-row')).toHaveCount(0);
  await expect(page.locator('fieldset input, fieldset select, fieldset button')).toHaveCount(0);
});
