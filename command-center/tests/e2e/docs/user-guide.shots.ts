// Screenshots for docs/USER-GUIDE.md, taken from the real app on the isolated ccs1 stack with a synthetic demo project.
// Not an acceptance case: no evidence, no gate. It creates two synthetic users (guide_dev, guide_owner) that see only the demo
// project, so the pictures are not crowded by test projects. Passwords are random per run and never written anywhere.
//
//   cd command-center; set -a; . .state/s1.env; set +a
//   CC_STAGE=S1 CC_ENV_FILE=$PWD/.state/s1.env E2E_BASE_URL=http://127.0.0.1:$CC_PLANKA_PORT \
//     npx playwright test -c tests/e2e/docs/playwright.config.ts
import { test, expect, request as pwRequest, type Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { boardUrl, dbq, EngineApi, engineAdmin, engineUrl, plankaUiLogin, pollUntil, ROOT, seedBoard, taskPageUrl } from '../support/s1';
import { command, registerFleetAgent, tmpDir } from '../support/s2';
import { createSpec, repoBind, saveRevision, startPipeline, stopPipeline, type Pipeline, type Proposal } from '../support/s3';
import { importCatalog, importRun, officialRuns, verifiesClean } from '../support/s5';

const OUT = process.env.GUIDE_OUT ?? path.join(ROOT, 'docs', 'user-guide', 'img');
const DEV = { username: 'guide_dev', password: `${randomBytes(12).toString('hex')}Aa1!` };
const OWNER = { username: 'guide_owner', password: `${randomBytes(12).toString('hex')}Aa1!` };

const PROPOSAL: Proposal = { tasks: [
  { key: 'A', title: '登入 API（帳號密碼驗證）', capability: 'dev', priority: 1, requirement_ids: ['REQ-LOGIN-1'], depends_on: [] },
  { key: 'B', title: '登入頁面', capability: 'dev', priority: 2, requirement_ids: ['REQ-LOGIN-2'], depends_on: ['A'] },
  { key: 'C', title: '登入流程 E2E 測試', capability: 'dev', priority: 2, requirement_ids: ['REQ-LOGIN-3'], depends_on: ['B'] },
] };
const SPEC_MD = `# 會員登入功能

## 目標
使用者可以用帳號密碼登入系統，登入失敗時看到清楚的錯誤訊息。

## 需求
- **REQ-LOGIN-1** 登入 API：驗證帳號密碼，成功回傳 session。
- **REQ-LOGIN-2** 登入頁面：帳號、密碼欄位與登入按鈕。
- **REQ-LOGIN-3** E2E 測試：成功登入、密碼錯誤兩種情境。

## 驗收條件
1. 正確帳密登入後進入首頁。
2. 錯誤密碼顯示「帳號或密碼錯誤」，不透露帳號是否存在。

## 非目標
- 第三方登入（Google、GitHub）。
`;

async function shot(page: Page, name: string, fullPage = false) {
  await page.waitForTimeout(600); // let the poll-driven panels settle
  const sync = page.getByTestId('sync-status'); // Command Center pages: shoot only once the header says 已同步
  if (await sync.count()) await expect(sync).toHaveAttribute('data-state', 'live', { timeout: 120_000 });
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage });
}
async function apiLogin(u: { username: string; password: string }): Promise<EngineApi> {
  const api = new EngineApi(await pwRequest.newContext());
  const r = await api.call('POST', '/auth/login', { data: u });
  expect(r.status, `login ${u.username}`).toBe(200);
  return api;
}
async function uiLogin(page: Page, u: { username: string; password: string }, snap?: string) {
  await page.context().clearCookies();
  await page.goto(`${engineUrl()}/login`);
  const form = page.getByTestId('login-form');
  await form.getByRole('textbox').first().fill(u.username);
  await form.locator('input[type=password]').fill(u.password);
  if (snap) await shot(page, snap);
  await form.getByRole('button').first().click();
  await expect(page).not.toHaveURL(/\/login(\?|$)/);
}
const state = async (api: EngineApi, id: string) => String((await api.task(id)).state);

test('user guide screenshots', async ({ page, request, browser }) => {
  fs.mkdirSync(OUT, { recursive: true });
  const userIds: Record<string, string> = {};
  for (const [u, v] of [[DEV, 'GUIDE_DEV_PW'], [OWNER, 'GUIDE_OWNER_PW']] as const) {
    process.env[v] = u.password;
    userIds[String(engineAdmin('ensure-user', '--username', u.username, '--password-env', v).user_id)] = u.username;
  }

  // Start clean: the demo users see only the project made by this run (earlier runs' grants are revoked).
  for (const g of dbq<{ user_id: string; project_id: string }>(
    'select user_id::text, project_id::text from engine.project_grants where user_id::text = any($1)', [Object.keys(userIds)])) {
    engineAdmin('revoke', '--username', userIds[g.user_id], '--project-id', g.project_id);
  }

  // Project: a Planka board with the five mapped lists, bound to an Engine project (scripts/engine-admin.sh bind-board).
  const seeded = await seedBoard(request, `示範 ${new Date().toISOString().slice(5, 16).replace('T', ' ')}`);
  engineAdmin('grant', '--username', DEV.username, '--project-id', seeded.projectId, '--role', 'operator');
  engineAdmin('grant', '--username', OWNER.username, '--project-id', seeded.projectId, '--role', 'owner');
  engineAdmin('grant', '--username', OWNER.username, '--role', 'repo_admin');
  repoBind(seeded.projectId);
  const dev = await apiLogin(DEV);
  const owner = await apiLogin(OWNER);

  // 1. Login
  await uiLogin(page, DEV, '01-login');

  // 2. Specification Studio: the developer writes, the owner approves (four eyes), then tasks are created from the approved version.
  const spec = await createSpec(dev, seeded.projectId, '會員登入功能');
  await saveRevision(dev, spec.id, { content_markdown: SPEC_MD, proposal: PROPOSAL });
  await page.goto(`${engineUrl()}/projects/${seeded.projectId}/specs`);
  await shot(page, '04-spec-list');
  const ownerPage = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
  await uiLogin(ownerPage, OWNER);
  await ownerPage.goto(`${engineUrl()}/specs/${spec.id}`);
  await expect(ownerPage.getByTestId('approve-btn')).toBeVisible();
  await ownerPage.getByTestId('approve-reason').fill('需求與驗收條件清楚，同意開工');
  await shot(ownerPage, '05-spec-approve', true);
  await ownerPage.getByTestId('approve-btn').click();
  await expect(ownerPage.getByRole('cell', { name: '已核准' })).toBeVisible(); // the button is clickable only after the approval returned
  await ownerPage.getByTestId('materialize-btn').click();
  await expect(ownerPage.getByTestId('materialize-result')).toBeVisible();
  await shot(ownerPage, '06-spec-materialized', true);
  const ids = (await ownerPage.getByTestId('materialize-result').getAttribute('data-task-ids'))!.split(',');
  const tasks = await Promise.all(ids.map((id) => dev.task(id)));
  const byKey = Object.fromEntries(tasks.map((t) => [String(t.proposal_key), t]));
  const [A, B, C] = [byKey.A, byKey.B, byKey.C];

  // 3. Release: B and C wait for their prerequisites (BLOCKED), A is dispatchable.
  for (const t of [A, B, C]) expect((await command(dev, t.id, 'ready')).status).toBe(200);
  await page.goto(`${engineUrl()}/projects`);
  await page.getByRole('button', { name: /示範/ }).first().click();
  await shot(page, '07-projects');
  await page.goto(`${engineUrl()}/projects/${seeded.projectId}/graph`);
  await expect(page.getByTestId('critical-path')).toBeVisible();
  await shot(page, '08-graph', true);
  await page.goto(taskPageUrl(seeded.projectId, B.id));
  await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'BLOCKED');
  await shot(page, '09-task-blocked', true);

  let pipe: Pipeline | undefined;
  try {
    // 4. Agents work: dev → independent review → validation → waits for the owner's merge approval.
    pipe = startPipeline(tmpDir('user-guide'), [seeded.projectId]);
    await pollUntil(() => state(dev, A.id), (s) => s !== 'READY', { timeoutMs: 60_000, message: 'A dispatched' });
    await page.goto(`${engineUrl()}/agents`);
    await shot(page, '12-agents', true);
    await pollUntil(() => state(dev, A.id), (s) => s === 'MERGE_PENDING', { timeoutMs: 180_000, message: 'A MERGE_PENDING' });
    await page.goto(`${engineUrl()}/`);
    await expect(page.getByTestId('dashboard-project').first()).toBeVisible();
    await shot(page, '02-overview', true);
    await ownerPage.goto(taskPageUrl(seeded.projectId, A.id));
    await expect(ownerPage.getByTestId('merge-approve')).toBeVisible();
    await shot(ownerPage, '10-task-merge-pending', true);
    await ownerPage.getByTestId('merge-approve').click();
    await expect(ownerPage.getByTestId('task-state')).toHaveAttribute('data-state', 'DONE', { timeout: 60_000 });
    await shot(ownerPage, '11-task-done', true);
    await pollUntil(() => state(dev, B.id), (s) => !['BLOCKED', 'READY'].includes(s), { timeoutMs: 60_000, message: 'B released' });
    await page.goto(`${engineUrl()}/`);
    await shot(page, '02b-overview-progress', true);
  } finally {
    stopPipeline(pipe);
  }

  // 5. Planka: the same work as cards in the mapped lists; a card links back to Command Center and carries stage notes.
  const pk = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
  await plankaUiLogin(pk);
  await pk.goto(boardUrl(seeded.boardId));
  await pk.waitForTimeout(2000);
  await shot(pk, '03-planka-board');
  await pk.getByText(String(A.title)).first().click();
  await pk.waitForTimeout(1500);
  await shot(pk, '03b-planka-card');
  await pk.close();

  // 6. Test & Evidence Center: catalog, a case, and a signed run with its video, trace and screenshots.
  importCatalog();
  const CASE = 'C1-001'; // an e2e case: its run carries video, trace and screenshots
  // the newest signed official run with this case that passes today's verifier (the guide needs no run of this exact commit)
  const run = officialRuns().filter((r) => r.manifest.results.some((x) => x.case_id === CASE)).reverse().find(verifiesClean);
  expect(run, `a clean signed official run with ${CASE}`).toBeTruthy();
  const runId = importRun(run!.dir, seeded.projectId);
  await page.goto(`${engineUrl()}/tests`);
  await shot(page, '13-tests');
  await page.goto(`${engineUrl()}/tests/cases/${CASE}`);
  await shot(page, '14-test-case');
  await page.goto(`${engineUrl()}/test-runs/${runId}`);
  await shot(page, '15-test-run');

  // 7. Repo 設定 (repo_admin) and a project's repository binding (owner).
  await ownerPage.goto(`${engineUrl()}/settings/repos`);
  await expect(ownerPage.getByTestId('nav-repos')).toBeVisible();
  await shot(ownerPage, '16-repo-settings'); // top of the page: the sandbox connection (the stack also holds test connections)
  await ownerPage.goto(`${engineUrl()}/projects/${seeded.projectId}/repository`);
  await shot(ownerPage, '17-project-repository', true);
  await ownerPage.close();

  // 8. The overview's Agent table with more than one page (20 a page): register idle extra agents on the demo project, last,
  //    so the earlier overview shots keep the three pipeline agents.
  for (let i = 0; i < 22; i++) registerFleetAgent(tmpDir('guide-agents'), 'claude-ai01', [seeded.projectId], ['dev']);
  await page.goto(`${engineUrl()}/`);
  const pager = page.getByTestId('agent-pager');
  await expect(pager).toBeVisible({ timeout: 60_000 });
  await page.waitForTimeout(600);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await shot(page, '02c-overview-agent-pager');
});
