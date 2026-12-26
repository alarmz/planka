// I7-102 匯入精靈畫面：未通過測試連線的 repo target 不能選並顯示原因；評估結果逐項與後果和 API 一致（W5 1、3；ADR-0024 I7-003。
// extension case, not in the frozen catalog: dev regression）。
// Given sandbox 連線下有一個從沒執行過測試連線的 target（cc-sandbox/i7-unchecked），以及測試連線通過的 cc-sandbox/app2；
//       outsider 有 project_creator
// When outsider 打開「匯入既有專案」；對未檢查的 target 直接呼叫 POST /imports；再從 app2 開始匯入並按「評估」
// Then 未檢查的 target 那一列標成不能選、按鈕停用、顯示原因（要先到 Repo 設定執行測試連線）；API 回 409 target_not_checked；
//      評估表的每一項（名稱、結果、後果）和 GET /imports/{id} 的 assessment 一致，不合格／注意的項目都寫出後果；有建議第一個任務時顯示
//      評估表剛好是固定的六項（空表或少一項都失敗），測試工具的可見值（data-tool 與文字）等於 API 的 has_test_command 值
// 第二例（P2-RW5 測試缺口：缺 CI／main 未保護）：
// Given sandbox GitLab 上一個只有 README 的 project cc-sandbox/i7-weak（沒有 .gitlab-ci.yml、沒有測試指令、main 未受保護；第一次執行時
//       以 GitLab root 建立並把 broker 加為 maintainer，之後重用），登記成 sandbox 連線的 repo target 並跑過測試連線（連線項目通過、
//       CI／保護項目不通過，所以可以選）
// When outsider 從這個 target 開始匯入並按「評估」
// Then main_protected、has_ci、has_test_command 三項「不合格」且各自顯示 API 給的後果；測試工具顯示「沒有偵測到」（data-tool 為空）；
//      顯示建議的第一個任務（補 CI 與基本測試），文字和 API 一致
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect, checkpoint } from '../support/fixtures';
import { brief, engineAdmin, engineLogin, engineUrl, s1Env, webLogin, type EngineApi, type Role } from '../support/s1';
import { app2Target, makeRepoAdmin, type RepoConnection } from '../support/r4';
import { glEnv } from '../support/s4';
import type { APIRequestContext } from '@playwright/test';
import { dropOutsiderGrants } from '../support/s3';

test.afterEach(() => dropOutsiderGrants());   // the outsider identity owns nothing on this stack once the test is over

type Item = { name: string; status: string; consequence: string | null; value?: unknown };
type Imp = { id: string; assessment: { complete: boolean; first_task_suggestion: string | null; items: Item[] } | null };
const UNCHECKED_PATH = 'cc-sandbox/i7-unchecked';
const UNCHECKED_GITLAB_ID = 987_654;   // never a real sandbox project: the target is only listed, never checked or bound
/** The six assessment items of ADR-0024 §2.4, in the Engine's order (imports.ASSESS_ITEMS). */
const ASSESS_ITEMS = ['has_main', 'main_protected', 'has_ci', 'has_test_command', 'repo_size', 'open_mrs'];
const WEAK_PATH = 'cc-sandbox/i7-weak';

const env = () => s1Env();
async function ensureRole(request: APIRequestContext, who: Role, role: string): Promise<() => void> {
  const had = (await (await engineLogin(request, who)).ok<{ roles: string[] }>('/me')).roles.includes(role);
  const username = env()[`CC_${who.toUpperCase()}_USERNAME`];
  if (!had) engineAdmin('grant', '--username', username, '--role', role);
  return () => { if (!had) engineAdmin('revoke', '--username', username, '--role', role); };
}
/** A sandbox target that has never been checked (created once, reused by later runs). */
async function uncheckedTarget(admin: EngineApi): Promise<void> {
  const sb = (await admin.ok<{ connections: RepoConnection[] }>('/repo-settings')).connections.find((c) => c.name === 'sandbox');
  expect(sb, 'sandbox connection').toBeTruthy();
  if (sb!.targets.some((t) => t.project_path === UNCHECKED_PATH)) return;
  const r = await admin.post(`/repo-connections/${sb!.id}/targets`, { gitlab_project_id: UNCHECKED_GITLAB_ID, project_path: UNCHECKED_PATH });
  expect(r.status, `create unchecked target: ${brief(r.body)}`).toBe(201);
}

/** Sandbox GitLab REST as root (s4.gl only does GET/PUT as the broker): the token goes in a 0600 header file, never on a command
 * line. `null` when GitLab answers 4xx/5xx (curl -f) or with an empty body. */
function glRoot<T = any>(method: 'GET' | 'POST' | 'DELETE', p: string, form: Record<string, string> = {}): T | null {
  const e = glEnv();
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gl-'));
  const hf = path.join(d, 'h');
  fs.writeFileSync(hf, `PRIVATE-TOKEN: ${e.CC_GITLAB_ROOT_TOKEN}\n`, { mode: 0o600 });
  try {
    const args = ['-fsS', '--cacert', e.CC_GITLAB_CA_FILE, '-X', method, '-H', `@${hf}`];
    for (const [k, v] of Object.entries(form)) args.push('--data-urlencode', `${k}=${v}`);
    const out = execFileSync('curl', [...args, `https://127.0.0.1:${e.CC_GITLAB_PORT}/api/v4${p}`],
      { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
    return (out ? JSON.parse(out) : null) as T;
  } catch {
    return null;
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
}
/** cc-sandbox/i7-weak: README only (no CI, no test command), main not protected, the broker a maintainer. Created once. */
function weakGitlabProject(): number {
  let p = glRoot<{ id: number }>('GET', `/projects/${encodeURIComponent(WEAK_PATH)}`);
  if (!p) {
    const g = glRoot<{ id: number }>('GET', '/groups/cc-sandbox');
    expect(g, 'sandbox group cc-sandbox').toBeTruthy();
    p = glRoot<{ id: number }>('POST', '/projects', { name: 'i7-weak', path: 'i7-weak', namespace_id: String(g!.id), visibility: 'private',
      initialize_with_readme: 'true', default_branch: 'main' });
    expect(p, `create ${WEAK_PATH} on the sandbox GitLab`).toBeTruthy();
  }
  if (!p) throw new Error(`${WEAK_PATH} missing on the sandbox GitLab`);
  const broker = glRoot<{ id: number }[]>('GET', '/users?username=cc-broker')?.[0];
  expect(broker, 'sandbox broker user').toBeTruthy();
  glRoot('POST', `/projects/${p.id}/members`, { user_id: String(broker!.id), access_level: '40' });   // 409 when already a member
  glRoot('DELETE', `/projects/${p.id}/protected_branches/main`);                                       // 404 when not protected
  expect(glRoot('GET', `/projects/${p.id}/repository/branches/main`), `${WEAK_PATH} has main`).toBeTruthy();
  expect(glRoot('GET', `/projects/${p.id}/protected_branches/main`), `${WEAK_PATH} main is not protected`).toBeNull();
  expect(glRoot('GET', `/projects/${p.id}/repository/files/.gitlab-ci.yml?ref=main`), `${WEAK_PATH} has no CI file`).toBeNull();
  return p.id;
}
/** The repo target of cc-sandbox/i7-weak on the sandbox connection, its 測試連線 run (connection items pass, CI/protection fail). */
async function weakTarget(admin: EngineApi): Promise<void> {
  const gid = weakGitlabProject();
  const sb = (await admin.ok<{ connections: RepoConnection[] }>('/repo-settings')).connections.find((c) => c.name === 'sandbox');
  expect(sb, 'sandbox connection').toBeTruthy();
  let t = sb!.targets.find((x) => x.project_path === WEAK_PATH);
  if (!t) {
    const r = await admin.post(`/repo-connections/${sb!.id}/targets`, { gitlab_project_id: gid, project_path: WEAK_PATH });
    expect(r.status, `create weak target: ${brief(r.body)}`).toBe(201);
    t = r.body as RepoConnection['targets'][number];
  }
  const chk = await admin.post(`/repo-targets/${t.id}/check`, {});
  expect(chk.status, `weak target check: ${brief(chk.body)}`).toBe(200);
}

test('I7-102 | 未通過測試連線的 target 不能選；評估逐項顯示結果與後果', {
  annotation: [{ type: 'case_id', description: 'I7-102' }, { type: 'requirement_id', description: 'ADR-0024 I7-003' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(180_000);
  consoleGuard.allow(/status of 401 \(Unauthorized\)/, 'taking the borrowed role back ends that account\'s session while its page is still polling');
  makeRepoAdmin();
  const admin = await engineLogin(request, 'viewer');
  await app2Target(admin);
  await uncheckedTarget(admin);
  const restore = await ensureRole(request, 'outsider', 'project_creator');
  try {
    const importer = await engineLogin(request, 'outsider');
    const targets = (await importer.ok<{ items: { id: string; project_path: string; selectable: boolean; reason: string | null }[] }>('/imports/targets')).items;
    const bad = targets.find((t) => t.project_path === UNCHECKED_PATH)!;
    const good = targets.find((t) => t.project_path === 'cc-sandbox/app2' && t.selectable)!;
    expect(bad.selectable).toBe(false);
    expect(good, 'app2 is selectable').toBeTruthy();

    await webLogin(page, 'outsider');
    await page.goto(`${engineUrl()}/projects/import`);
    const row = page.locator(`[data-testid="import-target"][data-target-id="${bad.id}"]`);
    await expect(row).toHaveAttribute('data-selectable', 'false');
    await expect(row.getByTestId('import-target-start')).toBeDisabled();
    await expect(row.getByTestId('import-target-reason')).toHaveText(bad.reason ?? '');
    await expect(row.getByTestId('import-target-reason')).toContainText('測試連線');
    await checkpoint(page, info, '01-unchecked-target');

    const refused = await importer.post('/imports', { repo_target_id: bad.id });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('target_not_checked');

    // 評估：畫面和 API 一致
    await page.locator(`[data-testid="import-target"][data-target-id="${good.id}"]`).getByTestId('import-target-start').click();
    await expect(page).toHaveURL(/\/projects\/import\/[0-9a-f-]{36}$/);
    const importId = page.url().split('/').pop()!;
    const s2 = page.getByTestId('import-step-2');
    await s2.getByTestId('import-assess-run').click();
    await expect(s2).toHaveAttribute('data-status', 'done');
    await s2.getByTestId('import-step-2-toggle').click();
    const api = await importer.ok<Imp>(`/imports/${importId}`);
    expect(api.assessment?.complete).toBe(true);
    // exactly the six items: an empty list (the loop below would not run) or a missing row fails here
    expect(api.assessment!.items.map((i) => i.name), 'API: the six assessment items').toEqual(ASSESS_ITEMS);
    await expect(s2.getByTestId('import-assess-item')).toHaveCount(ASSESS_ITEMS.length);
    for (const name of ASSESS_ITEMS) await expect(s2.locator(`[data-testid="import-assess-item"][data-name="${name}"]`), name).toHaveCount(1);
    const toolValue = api.assessment!.items.find((i) => i.name === 'has_test_command')!.value;
    const tool = typeof toolValue === 'string' ? toolValue : '';
    await expect(s2.getByTestId('import-test-tool'), 'the detected tool, not only the heading').toHaveAttribute('data-tool', tool);
    if (tool) await expect(s2.getByTestId('import-test-tool')).toContainText(tool);
    for (const it of api.assessment!.items) {
      const r = s2.locator(`[data-testid="import-assess-item"][data-name="${it.name}"]`);
      await expect(r, it.name).toHaveAttribute('data-status', it.status);
      if (it.status === 'fail' || it.status === 'warn') {
        expect(it.consequence, `${it.name} carries its consequence`).toBeTruthy();
        await expect(r).toContainText(it.consequence!);
      }
    }
    if (api.assessment!.first_task_suggestion) await expect(s2.getByTestId('import-first-task')).toHaveText(api.assessment!.first_task_suggestion);
    else await expect(s2.getByTestId('import-first-task')).toHaveCount(0);
    await expect(s2.getByTestId('import-test-tool')).toBeVisible();
    await checkpoint(page, info, '02-assessment');
  } finally {
    restore();
  }
});

test('I7-102 | 缺 CI、main 未保護的 repo：評估寫出後果並建議第一個任務', {
  annotation: [{ type: 'case_id', description: 'I7-102' }, { type: 'requirement_id', description: 'ADR-0024 I7-003' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  makeRepoAdmin();
  const admin = await engineLogin(request, 'viewer');
  await weakTarget(admin);
  const restore = await ensureRole(request, 'outsider', 'project_creator');
  try {
    const importer = await engineLogin(request, 'outsider');
    const targets = (await importer.ok<{ items: { id: string; project_path: string; selectable: boolean; reason: string | null }[] }>('/imports/targets')).items;
    const weak = targets.find((t) => t.project_path === WEAK_PATH);
    expect(weak?.selectable, `${WEAK_PATH} can be chosen (only the connection items decide): ${brief(weak)}`).toBe(true);

    await webLogin(page, 'outsider');
    await page.goto(`${engineUrl()}/projects/import`);
    await page.locator(`[data-testid="import-target"][data-target-id="${weak!.id}"]`).getByTestId('import-target-start').click();
    await expect(page).toHaveURL(/\/projects\/import\/[0-9a-f-]{36}$/);
    const importId = page.url().split('/').pop()!;
    const s2 = page.getByTestId('import-step-2');
    await s2.getByTestId('import-assess-run').click();
    await expect(s2).toHaveAttribute('data-status', 'done');
    await s2.getByTestId('import-step-2-toggle').click();

    const api = await importer.ok<Imp>(`/imports/${importId}`);
    expect(api.assessment?.complete).toBe(true);
    expect(api.assessment!.items.map((i) => i.name)).toEqual(ASSESS_ITEMS);
    await expect(s2.getByTestId('import-assess-item')).toHaveCount(ASSESS_ITEMS.length);
    for (const name of ['main_protected', 'has_ci', 'has_test_command']) {
      const it = api.assessment!.items.find((i) => i.name === name)!;
      expect(it.status, `API: ${name} fails for a README-only, unprotected repo`).toBe('fail');
      expect(it.consequence, `${name} carries its consequence`).toBeTruthy();
      const r = s2.locator(`[data-testid="import-assess-item"][data-name="${name}"]`);
      await expect(r).toHaveAttribute('data-status', 'fail');
      await expect(r).toContainText('不合格');
      await expect(r).toContainText(it.consequence!);
    }
    await expect(s2.getByTestId('import-test-tool')).toHaveAttribute('data-tool', '');
    await expect(s2.getByTestId('import-test-tool')).toContainText('沒有偵測到');
    expect(api.assessment!.first_task_suggestion, 'API suggests the first task').toBeTruthy();
    await expect(s2.getByTestId('import-first-task')).toHaveText(api.assessment!.first_task_suggestion!);
    await expect(s2.getByTestId('import-first-task')).toContainText('補 CI');
    await checkpoint(page, info, '03-weak-repo-assessment');
  } finally {
    await page.goto('about:blank');   // no page still polling as outsider when the borrowed role is taken back
    restore();
  }
});
