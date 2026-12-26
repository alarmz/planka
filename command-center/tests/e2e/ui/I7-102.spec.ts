// I7-102 匯入精靈畫面：未通過測試連線的 repo target 不能選並顯示原因；評估結果逐項與後果和 API 一致（W5 1、3；ADR-0024 I7-003。
// extension case, not in the frozen catalog: dev regression）。
// Given sandbox 連線下有一個從沒執行過測試連線的 target（cc-sandbox/i7-unchecked），以及測試連線通過的 cc-sandbox/app2；
//       outsider 有 project_creator
// When outsider 打開「匯入既有專案」；對未檢查的 target 直接呼叫 POST /imports；再從 app2 開始匯入並按「評估」
// Then 未檢查的 target 那一列標成不能選、按鈕停用、顯示原因（要先到 Repo 設定執行測試連線）；API 回 409 target_not_checked；
//      評估表的每一項（名稱、結果、後果）和 GET /imports/{id} 的 assessment 一致，不合格／注意的項目都寫出後果；有建議第一個任務時顯示
import { test, expect, checkpoint } from '../support/fixtures';
import { brief, engineAdmin, engineLogin, engineUrl, s1Env, webLogin, type EngineApi, type Role } from '../support/s1';
import { app2Target, makeRepoAdmin, type RepoConnection } from '../support/r4';
import type { APIRequestContext } from '@playwright/test';

type Item = { name: string; status: string; consequence: string | null };
type Imp = { id: string; assessment: { complete: boolean; first_task_suggestion: string | null; items: Item[] } | null };
const UNCHECKED_PATH = 'cc-sandbox/i7-unchecked';
const UNCHECKED_GITLAB_ID = 987_654;   // never a real sandbox project: the target is only listed, never checked or bound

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
