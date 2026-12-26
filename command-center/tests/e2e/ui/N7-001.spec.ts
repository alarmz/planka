// Given 獨立假 Notion、無檔案憑證、owner 兼 repo_admin 與沒有全域權限的 operator
// When 設定金鑰、驗證目的地、預覽核准規格、取消及確認、失敗重送、移除金鑰
// Then 不回填秘密，只有確認才派送，完成後有連結，未授權的人不能寫設定
import { randomUUID } from 'node:crypto';
import { request as pwRequest } from '@playwright/test';
import { test, expect, checkpoint } from '../support/fixtures';
import { engineAdmin, engineLogin, engineUrl, s1Env, seedBoard, webLogin } from '../support/s1';
import { approveRevision, createSpec, grant, proposalFixture, saveRevision } from '../support/s3';

test('N7-001~006 | 假 Notion 設定、審閱與歸檔', {
  annotation: ['001','002','003','004','005','006'].map(n => ({ type: 'case_id', description: 'N7-' + n })),
}, async ({ page, request, browser, consoleGuard }, info) => {
  consoleGuard.allow(/Failed to load resource: .*status of (409|422)\b/, 'N7-005 欄位錯誤與 N7-003 掃描拒絕');
  test.setTimeout(150000);
  const base = process.env.CC_NOTION_API_BASE?.replace(/\/$/, '');
  if (!base) throw Error('需要隔離的 CC_NOTION_API_BASE');
  const { projectId } = await seedBoard(request, 'N7-' + Date.now());
  grant('owner', projectId);
  grant('operator', projectId);
  engineAdmin('grant', '--username', s1Env().CC_OWNER_USERNAME, '--role', 'repo_admin');
  const owner = await engineLogin(request, 'owner');
  let author: Awaited<ReturnType<typeof engineLogin>> | undefined;
  // the Given "no key yet": a run that stopped half way leaves its key behind; take it out the way an administrator would
  if ((await owner.ok<{ source: string }>('/integrations/notion')).source === 'database') {
    expect((await owner.call('DELETE', '/integrations/notion/credential', { data: { password: s1Env().CC_OWNER_PASSWORD } })).status).toBe(200);
  }
  const settings = engineUrl() + '/settings/integrations';
  const project = engineUrl() + '/projects/' + projectId + '/notion';
  await webLogin(page, 'owner');
  await page.goto(settings);
  const by = (id: string) => page.getByTestId('notion-' + id);
  await expect(by('fake')).toHaveText('測試用假 Notion');
  await expect(by('status')).toHaveAttribute('data-state', 'unset');
  const control = async (data: object) => expect((await request.post(base + '/control', { data })).ok()).toBeTruthy();
  const creations = async () => {
    const calls: { path: string; body: { parent: object; children: unknown[] } }[] = await (await request.get(base + '/calls')).json();
    return calls.filter(c => c.path === '/v1/pages');
  };
  await control({ reset: true });
  const key = randomUUID();
  await by('key').fill(key);
  await by('password').fill(s1Env().CC_OWNER_PASSWORD);
  const response = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/notion/credential'));
  await by('save-key').click();
  await expect(by('key')).toHaveValue('');
  await expect(by('password')).toHaveValue('');
  expect((await (await response).text()).includes(key)).toBe(false);
  await expect(by('status')).toContainText(key.slice(-4));
  expect((await page.content()).includes(key)).toBe(false);
  await control({ failures: [401] });
  await by('test').click();
  await expect(by('status')).toHaveAttribute('data-state', 'invalid');
  await expect(by('result')).toContainText('驗證失敗');
  await by('test').click();
  await expect(by('result')).toContainText('連線成功');
  await page.goto(project);
  await by('enabled').check();
  await control({ properties: {} });
  await by('destination').selectOption({ index: 2 });
  await by('save').click();
  await expect(page.getByText(/請修正資料庫欄位/)).toContainText('rich_text');
  await by('destination').selectOption({ index: 1 });
  await by('auto-run').check();
  await by('save').click();
  await expect(by('saved')).toBeVisible();
  await page.reload();
  await expect(by('auto-run')).toBeChecked();
  await expect(by('adrs')).toContainText('ADR-0025');
  await expect(by('run')).toBeVisible();
  await by('adr').selectOption({ index: 1 });
  await expect(by('document')).toHaveAttribute('data-state', 'none');
  await by('archive').click();
  await expect(by('preview')).toContainText('page_id');
  await by('cancel').click();
  const other = await browser.newPage();
  try {
    await webLogin(other, 'operator');
    await other.goto(settings);
    await expect(other.getByTestId('error-banner')).toBeVisible();
    await expect(other.getByTestId('notion-key')).toHaveCount(0);
    await other.goto(project);
    await expect(other.getByTestId('notion-readonly')).toBeVisible();
    await expect(other.getByTestId('notion-save')).toHaveCount(0);
    await expect(other.getByTestId('notion-adrs')).toHaveCount(0);
  } finally { await other.close(); }

  async function openSpec(content_markdown: string) {
    // four-eyes: the operator writes, the owner approves (an author cannot approve their own revision)
    author ??= await engineLogin(await pwRequest.newContext(), 'operator');
    const spec = await createSpec(author, projectId, 'N7 ' + randomUUID());
    const rev = await saveRevision(author, spec.id, { content_markdown, proposal: proposalFixture('chain3') });
    expect((await approveRevision(owner, rev.id)).status).toBe(200);
    await page.goto(engineUrl() + '/specs/' + spec.id);
    await by('archive').click();
  }
  await openSpec('diff --git a/private b/private');
  await expect(page.getByText(/這份文件不能歸檔/)).toContainText(/diff.*第 \d+ 行/);
  await expect(by('preview')).toHaveCount(0);
  await openSpec('N7 內容' + '長'.repeat(2100));
  await expect(by('preview')).toContainText('N7 內容');
  await checkpoint(page, info, 'N7-preview');
  await page.setViewportSize({ width: 1024, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await by('cancel').click();
  expect(await creations()).toHaveLength(0);
  await by('archive').click();
  await control({ failures: [403] });
  const confirmation = page.waitForRequest(r => r.url().endsWith('/archive') && r.method() === 'POST');
  await by('confirm').click();
  expect((await confirmation).postDataJSON().confirm).toMatch(/^[a-f0-9]{64}$/);
  await expect(by('document')).toContainText('分享', { timeout: 30000 });
  await expect(by('archive')).toHaveText('重送');
  await by('archive').click();
  await by('confirm').click();
  await expect(by('link')).toHaveAttribute('href', /^https:\/\/www\.notion\.so\//, { timeout: 30000 });
  const calls = await creations();
  expect(calls).toHaveLength(2);
  expect(calls[1].body.parent).toHaveProperty('page_id');
  expect(JSON.stringify(calls[1].body.children)).toContain('N7 內容');
  await by('archive').click();
  await by('confirm').click();
  await expect(by('preview')).toHaveCount(0);
  await expect(by('link')).toBeVisible();
  expect(await creations()).toHaveLength(2);
  await page.goto(settings);
  await by('remove').click();
  await by('password').fill(s1Env().CC_OWNER_PASSWORD);
  await by('confirm-remove').click();
  await expect(by('password')).toHaveValue('');
  await expect(by('status')).toHaveAttribute('data-state', 'unset');
});
