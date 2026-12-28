// Screenshots for docs/USER-GUIDE.md §15–§19 (使用者與權限、AD 登入、提出新專案與 AI 起草、匯入既有專案、歸檔到 Notion), taken
// from the real app on the isolated ccs1 stack. Not an acceptance case: no evidence, no gate. It only writes the 28*–39* pictures.
// It uses its own synthetic accounts (guide_p2_*; random passwords) and one demo project per run. The planning agent of the
// proposal picture is driven by this script through the runner protocol (no model is called); the Notion pictures use the
// fake Notion of the test stack (scripts/notion-fake.sh) and the key saved for them is removed again at the end.
//
//   cd command-center; set -a; . .state/s1.env; set +a
//   CC_STAGE=S1 CC_ENV_FILE=$PWD/.state/s1.env E2E_BASE_URL=http://127.0.0.1:$CC_PLANKA_PORT CC_NOTION_API_BASE=http://127.0.0.1:47290 \
//     npx playwright test -c tests/e2e/docs/playwright.config.ts p2.shots
import { test, expect, request as pwRequest, type APIRequestContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { dbq, EngineApi, engineAdmin, engineUrl, pollUntil, ROOT, seedBoard } from '../support/s1';
import { registerFleetAgent, tmpDir, type FleetAgent } from '../support/s2';
import { createSpec } from '../support/s3';

const OUT = process.env.GUIDE_OUT ?? path.join(ROOT, 'docs', 'user-guide', 'img');
const pw = () => `${randomBytes(12).toString('hex')}Aa1!`;
type Account = { username: string; password: string };
const ADMIN: Account = { username: 'guide_p2_admin', password: pw() };   // user_admin, repo_admin, project_creator, fleet_admin
const OWNER: Account = { username: 'guide_p2_owner', password: pw() };
const DEV: Account = { username: 'guide_p2_dev', password: pw() };
const NEWCOMER = 'guide_p2_new';                                          // gets a one-time password (picture 31)
const ROLES = ['user_admin', 'repo_admin', 'project_creator', 'fleet_admin'];

let projectId = '';
let admin: EngineApi;

async function apiLogin(u: Account): Promise<EngineApi> {
  const api = new EngineApi(await pwRequest.newContext());
  const r = await api.call('POST', '/auth/login', { data: u });
  expect(r.status, `login ${u.username}`).toBe(200);
  return api;
}
async function uiLogin(page: Page, u: Account) {
  await page.context().clearCookies();
  await page.goto(`${engineUrl()}/login`);
  const form = page.getByTestId('login-form');
  await form.getByRole('textbox').first().fill(u.username);
  await form.locator('input[type=password]').fill(u.password);
  await form.getByRole('button').first().click();
  await expect(page).not.toHaveURL(/\/login(\?|$)/);
}
async function shot(page: Page, name: string, fullPage = false) {
  await page.waitForTimeout(800);
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage });
}
const idem = () => ({ 'Idempotency-Key': randomUUID() });

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ request }) => {
  const ids: Record<string, string> = {};
  for (const [u, v] of [[ADMIN, 'GUIDE_P2_ADMIN_PW'], [OWNER, 'GUIDE_P2_OWNER_PW'], [DEV, 'GUIDE_P2_DEV_PW']] as const) {
    process.env[v] = u.password;
    ids[String(engineAdmin('ensure-user', '--username', u.username, '--password-env', v).user_id)] = u.username;
  }
  // Start clean: the demo accounts see only the project of this run.
  for (const g of dbq<{ user_id: string; project_id: string }>(
    'select user_id::text, project_id::text from engine.project_grants where user_id::text = any($1)', [Object.keys(ids)])) {
    engineAdmin('revoke', '--username', ids[g.user_id], '--project-id', g.project_id);
  }
  for (const role of ROLES) engineAdmin('grant', '--username', ADMIN.username, '--role', role);
  projectId = (await seedBoard(request, '訂單系統（手冊示範）')).projectId;
  engineAdmin('grant', '--username', ADMIN.username, '--project-id', projectId, '--role', 'owner');
  engineAdmin('grant', '--username', OWNER.username, '--project-id', projectId, '--role', 'owner');
  engineAdmin('grant', '--username', DEV.username, '--project-id', projectId, '--role', 'operator');
  admin = await apiLogin(ADMIN);
});

test.afterAll(async () => {
  // the demo administrator keeps no global role between runs
  for (const role of ROLES) engineAdmin('revoke', '--username', ADMIN.username, '--role', role);
});

test('§15 使用者與權限', async ({ page }) => {
  await uiLogin(page, ADMIN);
  await page.goto(`${engineUrl()}/settings/users`);
  await page.getByTestId('users-query').fill('guide_p2');
  await page.getByTestId('users-search').click();
  await expect(page.getByTestId('user-row').first()).toBeVisible();
  await shot(page, '28-users', true);
  await page.goto(`${engineUrl()}/projects/${projectId}/members`);
  await expect(page.getByTestId('member-row').first()).toBeVisible();
  await shot(page, '29-members', true);
});

test('§16 登入設定與強制改密碼', async ({ page }) => {
  await uiLogin(page, ADMIN);
  await page.goto(`${engineUrl()}/settings/auth`);
  await expect(page.getByTestId('auth-settings-page')).toBeVisible();
  await expect(page.getByTestId('auth-loading')).toHaveCount(0);
  await shot(page, '30-auth-settings', true);

  // an account with a one-time password: only 「重設密碼」 makes the next sign-in change it, so the account is made (or was
  // left by an earlier run) and then given a one-time password
  await admin.call('POST', '/users', { data: { username: NEWCOMER, display_name: '新進同仁', password: pw() }, headers: idem() });
  const found = (await admin.ok<{ items: { id: string; username: string; version: number }[] }>(`/users?q=${NEWCOMER}`)).items
    .find((x) => x.username === NEWCOMER);
  expect(found, `${NEWCOMER} exists`).toBeTruthy();
  const reset = await admin.call<Record<string, unknown>>('POST', `/users/${found!.id}/reset-password`, { data: { expected_version: found!.version } });
  expect(reset.status, 'one-time password issued').toBe(200);
  const temporary = String(Object.entries(reset.body).find(([k]) => /password/i.test(k))?.[1] ?? '');
  expect(temporary.length, 'the answer carries the one-time password').toBeGreaterThan(8);
  await uiLogin(page, { username: NEWCOMER, password: temporary });
  await expect(page.getByTestId('password-gate')).toBeVisible();
  await shot(page, '31-change-password');
});

// ---------------------------------------------------------------- a planning agent driven by this script (runner protocol)
const DRAFT = { name: '訂單匯出', content_markdown: '# 訂單匯出\n\n## 目標\n讓客服可以把一段期間的訂單匯出成 CSV。\n\n## 需求\n- R1 依日期區間匯出\n- R2 匯出欄位可選\n',
  proposal: { tasks: [
    { key: 'export-api', title: '訂單匯出 API', priority: 1, capability: 'dev', requirement_ids: ['R1'], depends_on: [] },
    { key: 'export-ui', title: '匯出畫面與欄位選擇', priority: 2, capability: 'dev', requirement_ids: ['R2'], depends_on: ['export-api'] }] } };

async function agentCall(ctx: APIRequestContext, bearer: string, p: string, data: unknown, headers: Record<string, string> = {}) {
  const res = await ctx.fetch(`${engineUrl()}/api/v1${p}`, { method: 'POST', data, failOnStatusCode: false, headers: { Authorization: `Bearer ${bearer}`, ...headers } });
  const text = await res.text();
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: res.status(), body };
}
/** Claims the planning work of `proposalId`, acknowledges it and hands in DRAFT: the proposal then waits for its owner. */
async function draftAsAgent(agent: FleetAgent, proposalId: string) {
  const ctx = await pwRequest.newContext();
  const bearer = fs.readFileSync(agent.tokenFile, 'utf8').trim();
  try {
    const got = await pollUntil(() => agentCall(ctx, bearer, '/runner/claim', { agent_id: agent.agentId }), (x) => x.status === 200,
      { timeoutMs: 40_000, message: 'the demo plan agent is handed the planning work' });
    expect(got.body.envelope?.proposal_id, 'the agent got the demo proposal').toBe(proposalId);
    const lease = { epoch: got.body.epoch, fencing_token: got.body.fencing_token };
    const at = () => new Date().toISOString();
    const started = await agentCall(ctx, bearer, `/attempts/${got.body.attempt_id}/events`,
      { events: [{ attempt_id: got.body.attempt_id, epoch: lease.epoch, seq: 0, kind: 'started', at: at(), data: { stage_kind: 'plan' } }], fencing_token: lease.fencing_token });
    expect(started.status).toBe(202);
    const done = await agentCall(ctx, bearer, `/attempts/${got.body.attempt_id}/finish`,
      { ...lease, head_sha: null, tree_clear: true, exit_code: 0, findings: [DRAFT] }, idem());
    expect(done.status, JSON.stringify(done.body).slice(0, 300)).toBe(200);
  } finally { await ctx.dispose(); }
}

test('§17 提出新專案與 AI 起草', async ({ page }) => {
  await uiLogin(page, ADMIN);
  await page.goto(`${engineUrl()}/proposals?new=1`);
  await expect(page.getByTestId('proposal-form')).toBeVisible();
  await page.getByTestId('proposal-idea').fill('客服常常要查某段期間的訂單。想做一個「訂單匯出」：選日期區間與欄位，匯出成 CSV，先給客服部用。');
  // the form alone: the list below it holds whatever other runs left on the shared test stack
  await page.waitForTimeout(800);
  await page.getByTestId('proposal-form').screenshot({ path: path.join(OUT, '32-proposal-new.png') });

  // planning work other runs left behind would be handed to the demo agent first: it is rejected (test stack only)
  const left = (await admin.ok<{ items: { id: string; status: string; project_id: string | null; version: number }[] }>('/proposals')).items;
  for (const p of left.filter((x) => x.status === 'planning' && !x.project_id)) await admin.post(`/proposals/${p.id}/reject`, { expected_version: p.version });
  const made = await admin.call<{ id: string }>('POST', '/proposals',
    { data: { idea: '訂單匯出：選日期區間與欄位，匯出成 CSV，先給客服部用。', owner_username: OWNER.username }, headers: idem() });
  expect(made.status, JSON.stringify(made.body).slice(0, 300)).toBe(201);
  const agent = registerFleetAgent(tmpDir('guide-p2'), 'codex-ai02', [projectId], ['plan']);
  try {
    await draftAsAgent(agent, made.body.id);
  } finally {
    engineAdmin('agent-state', '--agent-id', agent.agentId, '--state', 'disabled');
  }
  await uiLogin(page, OWNER);
  await page.goto(`${engineUrl()}/proposals/${made.body.id}`);
  await expect(page.getByTestId('proposal-page')).toBeVisible();
  await expect(page.getByTestId('proposal-status')).not.toHaveText(/規劃中|起草中/);
  await shot(page, '33-proposal-detail', true);

  await createSpec(await apiLogin(OWNER), projectId, '訂單匯出');
  await page.goto(`${engineUrl()}/projects/${projectId}/specs`);
  await page.getByTestId('ai-draft-open').first().click();
  await page.getByTestId('ai-draft-input').fill('依客服部的需求，補上匯出欄位清單與權限檢查的驗收條件。');
  await shot(page, '34-ai-draft', true);
});

test('§18 匯入既有專案', async ({ page }) => {
  await uiLogin(page, ADMIN);
  const target = (await admin.ok<{ items: { id: string; project_path: string; selectable: boolean }[] }>('/imports/targets')).items
    .find((x) => x.project_path === 'cc-sandbox/app2' && x.selectable);
  expect(target, 'the sandbox repository cc-sandbox/app2 is offered').toBeTruthy();
  const started = await admin.call<{ id: string }>('POST', '/imports', { data: { repo_target_id: target!.id }, headers: idem() });
  expect(started.status).toBe(201);
  expect((await admin.call('POST', `/imports/${started.body.id}/assess`, { data: {} })).status).toBe(200);
  await page.goto(`${engineUrl()}/projects/import/${started.body.id}`);
  await expect(page.getByTestId('import-page')).toBeVisible();
  // a finished step is folded once the page moves on to the next one: open the assessment again for the picture
  if (!(await page.getByTestId('import-assess-item').first().isVisible())) await page.getByTestId('import-step-2-toggle').click();
  await expect(page.getByTestId('import-assess-item').first()).toBeVisible();
  await shot(page, '35-import-start', true);
  expect((await admin.call('PUT', `/imports/${started.body.id}/board`, { data: { mode: 'create', name: `app2 匯入示範 ${Date.now() % 10000}` } })).status).toBe(200);
  await page.reload();
  await expect(page.getByTestId('import-page')).toBeVisible();
  await shot(page, '36-import-steps', true);
});

test('§19 歸檔到 Notion', async ({ page }) => {
  expect(process.env.CC_NOTION_API_BASE, 'the fake Notion of the test stack (scripts/notion-fake.sh env)').toBeTruthy();
  const by = (id: string) => page.getByTestId('notion-' + id);
  await uiLogin(page, ADMIN);
  if ((await admin.ok<{ source: string }>('/integrations/notion')).source === 'database') {
    await admin.call('DELETE', '/integrations/notion/credential', { data: { password: ADMIN.password } });
  }
  try {
    await page.goto(`${engineUrl()}/settings/integrations`);
    await expect(by('status')).toBeVisible();
    await by('key').fill(`ntn_${randomBytes(20).toString('hex')}`);   // synthetic; the fake Notion accepts any key
    await by('password').fill(ADMIN.password);
    await by('save-key').click();
    await expect(by('key')).toHaveValue('');
    await by('test').click();
    await expect(by('result')).toContainText('連線成功');
    await shot(page, '37-notion-settings', true);

    await page.goto(`${engineUrl()}/projects/${projectId}/notion`);
    await by('enabled').check();
    await by('destination').selectOption({ index: 1 });
    await by('save').click();
    await expect(by('saved')).toBeVisible();
    await shot(page, '38-project-notion', true);

    await by('adr').selectOption({ index: 1 });
    await by('archive').click();
    await expect(by('preview')).toBeVisible();
    await shot(page, '39-notion-archive', true);
    await by('cancel').click();
  } finally {
    await admin.call('DELETE', '/integrations/notion/credential', { data: { password: ADMIN.password } });
  }
});
