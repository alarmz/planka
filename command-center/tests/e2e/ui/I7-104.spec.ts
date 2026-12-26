// I7-104 匯入精靈第 7 步「請 AI 起草」：顯示起草進度、沒有可用的規劃 agent 時顯示後端的提示、重新整理後接續（W5 3；ADR-0024
// I7-001 的 AI 路徑在畫面上的部分；草稿真的被起草由後端整合測試涵蓋。extension case, not in the frozen catalog: dev regression）。
// Given outsider 有 project_creator，已用 app2 開始匯入並建好看板（新專案沒有指派任何 agent）
// When outsider 打開第 7 步，按「請 AI 起草」，再重新整理
// Then 起草進度依 API 的 spec_state 標出目前狀態（已請求／規劃中／等待回答／失敗／完成）；plan_agent_available 為 false 時顯示後端的
//      hint；起草進行中不提供「我自己寫」；重新整理後狀態一樣；失敗時提供「再請 AI 起草一次」與「改成我自己寫」
import { test, expect, checkpoint } from '../support/fixtures';
import { engineAdmin, engineLogin, engineUrl, idem, s1Env, webLogin, type EngineApi, type Role } from '../support/s1';
import { app2Target, makeRepoAdmin } from '../support/r4';
import type { APIRequestContext } from '@playwright/test';

type Step = { key: string; status: string; spec_state: string | null; plan_agent_available: boolean; hint: string | null; mode: string | null };
type Imp = { id: string; project_id: string | null; steps: Step[] };
const LABEL: Record<string, string> = { requested: '已請求', planning: '規劃中', needs_input: '等待回答', failed: '失敗', drafted: '完成' };
const env = () => s1Env();
async function ensureRole(request: APIRequestContext, who: Role, role: string): Promise<() => void> {
  const had = (await (await engineLogin(request, who)).ok<{ roles: string[] }>('/me')).roles.includes(role);
  const username = env()[`CC_${who.toUpperCase()}_USERNAME`];
  if (!had) engineAdmin('grant', '--username', username, '--role', role);
  return () => { if (!had) engineAdmin('revoke', '--username', username, '--role', role); };
}
async function importWithBoard(api: EngineApi, name: string): Promise<Imp> {
  const t = (await api.ok<{ items: { id: string; project_path: string; selectable: boolean }[] }>('/imports/targets')).items
    .find((x) => x.project_path === 'cc-sandbox/app2' && x.selectable);
  expect(t, 'app2 selectable').toBeTruthy();
  const started = await api.call<Imp>('POST', '/imports', { data: { repo_target_id: t!.id }, headers: { 'Idempotency-Key': idem() } });
  expect(started.status).toBe(201);
  const board = await api.call<Imp>('PUT', `/imports/${started.body.id}/board`, { data: { mode: 'create', name } });
  expect(board.status).toBe(200);
  return board.body;
}
const specOf = (imp: Imp) => imp.steps.find((s) => s.key === 'spec')!;

test('I7-104 | 第 7 步 AI 起草顯示進度與提示，重新整理後接續', {
  annotation: [{ type: 'case_id', description: 'I7-104' }, { type: 'requirement_id', description: 'ADR-0024 I7-001' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  makeRepoAdmin();
  await app2Target(await engineLogin(request, 'viewer'));
  const restore = await ensureRole(request, 'outsider', 'project_creator');
  try {
    const importer = await engineLogin(request, 'outsider');
    const imp = await importWithBoard(importer, `I7-104-${Date.now()}`);
    await webLogin(page, 'outsider');
    await page.goto(`${engineUrl()}/projects/import/${imp.id}`);
    const s7 = page.getByTestId('import-step-7');
    await expect(s7).toHaveAttribute('data-status', 'todo');
    await s7.getByTestId('import-step-7-toggle').click();
    const before = specOf(await importer.ok<Imp>(`/imports/${imp.id}`));
    if (!before.plan_agent_available) await expect(s7.getByTestId('import-spec-hint')).toHaveText(before.hint ?? '');
    await expect(s7.getByTestId('import-spec-ai')).toBeVisible();
    await expect(s7.getByTestId('import-spec-self')).toBeVisible();

    await s7.getByTestId('import-spec-note').fill('先整理現況，下一步補測試');
    await s7.getByTestId('import-spec-ai').click();
    await expect(s7.getByTestId('import-spec')).toHaveAttribute('data-mode', 'ai');
    const after = specOf(await importer.ok<Imp>(`/imports/${imp.id}`));
    expect(after.mode).toBe('ai');
    const check = async (state: string) => {
      await expect(s7.getByTestId('import-spec')).toHaveAttribute('data-spec-state', state);
      await expect(s7.locator('[data-testid="import-spec-progress"] li[data-current="true"]')).toHaveText(LABEL[state]);
      if (['requested', 'planning', 'needs_input'].includes(state)) {
        await expect(s7.getByTestId('import-spec-self'), 'no switching while it drafts').toHaveCount(0);
      }
      if (state === 'failed') {
        await expect(s7.getByTestId('import-spec-ai')).toHaveText('再請 AI 起草一次');
        await expect(s7.getByTestId('import-spec-self')).toHaveText('改成我自己寫');
      }
    };
    // The state can move on its own (a plan agent may pick it up): the page shows whatever the API says at that moment.
    const now = specOf(await importer.ok<Imp>(`/imports/${imp.id}`)).spec_state!;
    if (now !== 'drafted') await check(now);
    await checkpoint(page, info, '01-ai-requested');

    await page.reload();
    await expect(s7, 'steps 2, 4-6 are still open, so step 7 starts collapsed').toHaveAttribute('data-open', 'false');
    await s7.getByTestId('import-step-7-toggle').click();
    const reread = specOf(await importer.ok<Imp>(`/imports/${imp.id}`));
    if (reread.spec_state === 'drafted') await expect(s7).toHaveAttribute('data-status', 'done');
    else await check(reread.spec_state!);
    if (!reread.plan_agent_available && reread.spec_state !== 'failed' && reread.spec_state !== 'drafted') {
      await expect(s7.getByTestId('import-spec-hint')).toHaveText(reread.hint ?? '');
    }
  } finally {
    restore();
  }
});
