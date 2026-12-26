// Given 獨立假 Notion、無檔案憑證、owner 兼 repo_admin 與沒有全域權限的 operator
// When 設定金鑰、驗證目的地、預覽核准規格、取消及確認、失敗重送、移除金鑰
// Then 不回填秘密，只有確認才派送，完成後有連結，未授權的人不能寫設定
import { randomUUID } from 'node:crypto';
import { request as pwRequest } from '@playwright/test';
import { test, expect, checkpoint } from '../support/fixtures';
import { engineAdmin, engineLogin, engineUrl, s1Env, seedBoard, webLogin } from '../support/s1';
import { approveRevision, createSpec, grant, proposalFixture, saveRevision } from '../support/s3';

// N7-004 僅驗手動重送、005 僅驗目的地及長段落、006 僅驗設定及確認。背景派送由 E6 驗證。
let restoreRole: (() => void) | undefined;
test.afterEach(() => { restoreRole?.(); restoreRole = undefined; });

test('N7-001~003 | 假 Notion 設定、審閱與歸檔', {
  annotation: ['001','002','003'].map(n => ({ type: 'case_id', description: 'N7-' + n })),
}, async ({ page, request, browser, consoleGuard }, info) => {
  consoleGuard.allow(/Failed to load resource: .*status of (409|422)\b/, 'N7-005 欄位錯誤與 N7-003 掃描拒絕');
  consoleGuard.allow(/Failed to load resource: .*status of (403|404)\b/, 'T1 密碼錯誤與未連結的測試執行');
  test.setTimeout(150000);
  const base = process.env.CC_NOTION_API_BASE?.replace(/\/$/, '');
  if (!base) throw Error('需要隔離的 CC_NOTION_API_BASE');
  const { projectId } = await seedBoard(request, 'N7-' + Date.now());
  grant('owner', projectId);
  grant('operator', projectId);
  grant('viewer', projectId);
  // The owner identity is not a repo_admin on this stack (R4-001 and PM8-003 start from that): the role is taken back after
  // the test when this test was the one that added it.
  const ownerName = s1Env().CC_OWNER_USERNAME;
  if (!(await (await engineLogin(request, 'owner')).ok<{ roles: string[] }>('/me')).roles.includes('repo_admin')) {
    engineAdmin('grant', '--username', ownerName, '--role', 'repo_admin');
    restoreRole = () => { engineAdmin('revoke', '--username', ownerName, '--role', 'repo_admin'); };
  }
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
  await by('password').fill(randomUUID());
  await by('save-key').click();
  await expect(page.getByText(/登入密碼錯誤/)).toBeVisible();
  await expect(by('password')).toHaveValue('');
  await expect(by('key')).toHaveValue('');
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
  // T1 空清單保留後端提示，重新整理後回到假 Notion。
  await page.route('**/notion/destinations', route => route.fulfill({ json: { items: [], hint: 'Share first' } }));
  await page.goto(project);
  await expect(page.getByText(/分享給整合.*Share first/)).toBeVisible();
  await page.unroute('**/notion/destinations');
  await by('refresh').click();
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
  // T1 另一個寫入者先變更版本，舊表單須重讀並捨棄草稿。
  const path = '/projects/' + projectId + '/notion';
  const saved = await owner.ok<{ version: number; destination: string; kind: string }>(path);
  expect((await owner.call('PUT', path, { data: { expected_version: saved.version, destination: saved.destination,
    kind: saved.kind, auto: ['run', 'task'], enabled: true } })).status).toBe(200);
  await by('save').click();
  await expect(page.getByText(/資料已被別人更新/)).toBeVisible();
  await expect(by('auto-task')).toBeChecked();
  await by('run').fill(randomUUID());
  await by('lookup').click();
  await by('archive').click();
  await expect(by('document')).toContainText('請確認執行 ID');
  await expect(by('document')).not.toContainText('沒有此專案的權限');
  // 用固定的預覽回應驗證 run 路徑與內容，不依賴主機上的簽署報告。
  const runId = randomUUID();
  await page.route('**/api/v1' + path + '/run/' + runId + '/preview', route => route.fulfill({
    json: { digest: 'a'.repeat(64), parent: { page_id: saved.destination }, properties: {}, batches: [[{ text: '執行報告預覽' }]] },
  }), { times: 1 });
  await by('run').fill(runId);
  await by('lookup').click();
  await by('archive').click();
  await expect(by('preview')).toContainText('執行報告預覽');
  await by('cancel').click();
  await by('run').clear();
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
  const callCount = async () => (await (await request.get(base + '/calls')).json()).length;
  const before = await callCount();
  await by('archive').click();
  await by('confirm').click();
  await expect(by('preview')).toHaveCount(0);
  await expect(by('link')).toBeVisible();
  await page.waitForTimeout(2500); // notion_archiver 每秒執行，涵蓋更新用的 PATCH。
  expect(await callCount()).toBe(before);
  expect(await creations()).toHaveLength(2);

  // T1 同一個已確認的規格，viewer 只能看，operator 預覽後送空物件。
  for (const role of ['viewer', 'operator'] as const) {
    const member = await browser.newPage();
    try {
      await webLogin(member, role);
      await member.goto(page.url());
      await expect(member.getByTestId('notion-link')).toBeVisible();
      const action = member.getByTestId('notion-archive');
      if (role === 'viewer') await expect(action).toHaveCount(0);
      else {
        await action.click();
        await expect(member.getByTestId('notion-preview')).toContainText('N7 內容');
        const sent = member.waitForResponse(r => r.url().endsWith('/archive') && r.request().method() === 'POST');
        await member.getByTestId('notion-confirm').click();
        const result = await sent;
        expect(result.status()).toBe(200);
        expect(result.request().postDataJSON()).toEqual({});
      }
    } finally { await member.close(); }
  }
  // m3 暫時失敗時保留已開啟的對話框，兩種讀取都要實際發生。
  consoleGuard.allow(/Failed to load resource: .*status of 502\b/, 'm3 設定與文件輪詢暫時失敗');
  await page.clock.install();
  await page.reload();
  await by('archive').click();
  await expect(by('preview')).toBeVisible();
  const dialog = await by('preview').elementHandle();
  for (const suffix of ['', '/spec/*']) {
    await page.route('**/api/v1' + path + suffix, route => route.fulfill({
      status: 502, json: { code: 'notion_unavailable' },
    }), { times: 1 });
  }
  const failures = [
    page.waitForResponse(r => r.status() === 502 && r.url().endsWith(path)),
    page.waitForResponse(r => r.status() === 502 && r.url().includes(path + '/spec/')),
  ];
  await page.clock.fastForward(61000);
  await Promise.all(failures);
  await expect(page.getByTestId('error-banner').first()).toContainText('notion_unavailable');
  await expect(by('preview')).toBeVisible();
  expect(await dialog.evaluate(node => node.isConnected)).toBe(true);
  await by('cancel').click();
  await page.goto(settings);
  // m5 模擬移除期間伺服器新增檔案，不碰 stack 的 secrets。
  await by('remove').click();
  await page.route('**/integrations/notion/credential', route => route.fulfill({
    status: 409, json: { code: 'file_credential' },
  }), { times: 1 });
  await page.route('**/integrations/notion', route => route.fulfill({
    json: { status: 'configured', source: 'file', fake: true },
  }), { times: 1 });
  await by('password').fill(randomUUID());
  await by('confirm-remove').click();
  await expect(by('status')).toContainText('伺服器檔案');
  await expect(by('remove')).toHaveCount(0);
  await expect(by('test')).toBeEnabled();
  await page.reload();
  await by('remove').click();
  await by('password').fill(s1Env().CC_OWNER_PASSWORD);
  await by('confirm-remove').click();
  await expect(by('password')).toHaveValue('');
  await expect(by('status')).toHaveAttribute('data-state', 'unset');
});
