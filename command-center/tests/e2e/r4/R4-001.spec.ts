// R4-001 Repo 設定：連線、GitLab project、測試連線 (ADR-0019 §3; extension case, not in the frozen catalog: dev regression).
// Given repo_admin（viewer 帳號）與 env 啟動時建好的 sandbox 連線
// When 開 Repo 設定、測試連線、新增連線與 GitLab project
// Then secret 只顯示有沒有設定；測試連線逐項結果；非 repo_admin 看不到；token 不出現在頁面
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, webLogin } from '../support/s1';
import { glProject2, makeRepoAdmin } from '../support/r4';
import { glEnv, noSecretIn, sandboxMainHealthy } from '../support/s4';

test('R4-001 | Repo 設定：連線、GitLab project、測試連線', {
  annotation: [{ type: 'case_id', description: 'R4-001' }, { type: 'requirement_id', description: 'ADR-0019' }],
}, async ({ page, request, browser, consoleGuard }, info) => {
  test.setTimeout(300_000);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 400/,
    'the step that submits a GitLab host outside the server allowlist expects the Engine to answer 400');
  sandboxMainHealthy();
  makeRepoAdmin();
  const stamp = Date.now().toString(36);

  // A project owner who is not repo_admin: no menu entry, the page refuses.
  const ownerPage = await browser.newPage();
  await webLogin(ownerPage, 'owner');
  await expect(ownerPage.getByTestId('nav-tests')).toBeVisible();
  await expect(ownerPage.getByTestId('nav-repos')).toHaveCount(0);
  await ownerPage.goto(`${engineUrl()}/settings/repos`);
  await expect(ownerPage.getByTestId('error-banner')).toContainText('repo_admin');
  await checkpoint(ownerPage, info, '01-owner-refused');
  await ownerPage.close();

  // repo_admin: the sandbox connection with its secret files present; 測試連線 on the sandbox project is all green.
  await webLogin(page, 'viewer');
  await page.getByTestId('nav-repos').click();
  const sb = page.locator('[data-testid=repo-connection][data-name=sandbox]');
  await expect(sb).toBeVisible();
  for (const k of ['token', 'ca', 'webhook']) await expect(sb.getByTestId(`secret-${k}`)).toHaveAttribute('data-state', 'present');
  await expect(sb.getByTestId('secret-hint')).toHaveCount(0);
  const app = sb.locator('[data-testid=repo-target][data-project-path="cc-sandbox/app"]');
  await app.getByTestId('target-check-run').click();
  await expect(app.getByTestId('target-check')).toHaveAttribute('data-ok', 'true', { timeout: 60_000 });
  await app.getByTestId('target-check').locator('summary').click();
  const items = app.getByTestId('check-item');
  await expect(items).toHaveCount(8);
  for (const n of ['secrets', 'tls', 'token', 'project', 'permission', 'main_protected', 'webhook', 'ci']) {
    await expect(app.locator(`[data-testid=check-item][data-name=${n}]`)).toHaveAttribute('data-status', 'pass');
  }
  await checkpoint(page, info, '02-sandbox-check-green');

  // Second GitLab project on the same connection (several repos per Engine), checked green.
  const app2 = sb.locator('[data-testid=repo-target][data-project-path="cc-sandbox/app2"]');
  if (await app2.count() === 0) {
    const f = sb.getByTestId('target-add-form');
    await f.getByLabel('GitLab project ID').fill(glProject2());
    await f.getByLabel('路徑（group/project）').fill('cc-sandbox/app2');
    await f.getByRole('button', { name: '加入 GitLab project' }).click();
    await expect(app2).toBeVisible();
  }
  await app2.getByTestId('target-check-run').click();
  await expect(app2.getByTestId('target-check')).toHaveAttribute('data-ok', 'true', { timeout: 60_000 });

  // A new connection whose secret files are not on the server: shown as missing with the operator hint; its check fails at secrets.
  const add = page.getByTestId('connection-add-form');
  await add.getByLabel('名稱（英文小寫、數字、-）').fill(`r4-${stamp}`);
  await add.getByLabel('GitLab 網址（https）').fill('https://gitlab.ccs4.test');
  await add.getByLabel('Secret 名稱').fill(`r4-none-${stamp}`);
  await add.getByRole('button', { name: '新增連線' }).click();
  const card = page.locator(`[data-testid=repo-connection][data-name="r4-${stamp}"]`);
  await expect(card).toBeVisible();
  for (const k of ['token', 'ca', 'webhook']) await expect(card.getByTestId(`secret-${k}`)).toHaveAttribute('data-state', 'missing');
  await expect(card.getByTestId('secret-hint')).toContainText(`gitlab/r4-none-${stamp}/`);
  const tf = card.getByTestId('target-add-form');
  await tf.getByLabel('GitLab project ID').fill(glEnv().CC_GITLAB_PROJECT_ID);
  await tf.getByLabel('路徑（group/project）').fill('cc-sandbox/app');
  await tf.getByRole('button', { name: '加入 GitLab project' }).click();
  const t = card.getByTestId('repo-target');
  await expect(t).toHaveCount(1);
  await t.getByTestId('target-check-run').click();
  await expect(t.getByTestId('target-check')).toHaveAttribute('data-ok', 'false', { timeout: 30_000 });
  await t.getByTestId('target-check').locator('summary').click();
  await expect(t.locator('[data-testid=check-item][data-name=secrets]')).toHaveAttribute('data-status', 'fail');
  await expect(t.locator('[data-testid=check-item][data-name=tls]')).toHaveAttribute('data-status', 'skipped');
  await checkpoint(page, info, '03-new-connection-secrets-missing');

  // A host outside the server allowlist is refused.
  await add.getByLabel('名稱（英文小寫、數字、-）').fill(`r4x-${stamp}`);
  await add.getByLabel('GitLab 網址（https）').fill('https://gitlab.evil.example');
  await add.getByLabel('Secret 名稱').fill('sandbox');
  await add.getByRole('button', { name: '新增連線' }).click();
  await expect(page.getByTestId('error-banner').last()).toContainText('允許清單');
  await expect(page.locator(`[data-testid=repo-connection][data-name="r4x-${stamp}"]`)).toHaveCount(0);

  noSecretIn('Repo 設定 page', await page.content());
  const adm = await engineLogin(request, 'viewer');
  noSecretIn('/repo-settings', JSON.stringify(await adm.ok('/repo-settings')));
  await checkpoint(page, info, '04-final');
});
