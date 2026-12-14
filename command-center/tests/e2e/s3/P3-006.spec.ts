// P3-006 跨專案 Global View (FR-P3-006, owner W5, profile fake, mode ui). TDD RED until S3 lands (ADR-0012 §6).
// Given 兩 project、多種狀態、父子任務
// When 登入、篩選、點入 DAG、變更 scope
// Then 計數與 DB 一致、不重複父任務、空 scope N/A、阻塞理由正確
import { request as pwRequest } from '@playwright/test';
import { test, expect, checkpoint } from '../support/fixtures';
import { dbq, engineLogin, engineUrl, pollUntil, seedBoard, webLogin } from '../support/s1';
import { command, heldTask, readyTask, tmpDir } from '../support/s2';
import {
  approveMerge, approvedDag, dashboard, dbStateCounts, grant, repoBind, startPipeline, stopPipeline, type Pipeline, type Proposal,
} from '../support/s3';

const FAMILY: Proposal = { tasks: [
  { key: 'P', title: '里程碑（父）', capability: 'dev', priority: 2, requirement_ids: ['REQ-M'], depends_on: [] },
  { key: 'A', title: '子任務 A', capability: 'dev', priority: 1, requirement_ids: ['REQ-A'], depends_on: [], parent: 'P' },
  { key: 'B', title: '子任務 B', capability: 'dev', priority: 2, requirement_ids: ['REQ-B'], depends_on: ['A'], parent: 'P' },
  { key: 'X', title: '將被取消', capability: 'dev', priority: 3, requirement_ids: [], depends_on: [] },
] as Proposal['tasks'] };

/** progress per ADR-0012 §6 straight from the DB: approved, not canceled, not a parent. */
function dbProgress(projectId: string) {
  const r = dbq<{ done: number; scope: number }>(`
    select count(*) filter (where t.state = 'DONE')::int done, count(*)::int scope
      from engine.tasks t join engine.approvals a on a.id = t.approval_id and a.decision = 'approve'
     where t.project_id = $1 and t.state <> 'CANCELED'
       and not exists (select 1 from engine.tasks c where c.parent_task_id = t.id)`, [projectId])[0];
  return { done: r.done, scope: r.scope, attr: r.scope === 0 ? 'NA' : String(r.done / r.scope) };
}

test('P3-006 | 跨專案 Global View', {
  annotation: [{ type: 'case_id', description: 'P3-006' }, { type: 'requirement_id', description: 'FR-P3-006' }],
}, async ({ page, request }, info) => {
  test.setTimeout(360_000);
  const label = `P3-006-${Date.now()}`;
  const p1 = await seedBoard(request, `${label}-1`);
  const p2 = await seedBoard(request, `${label}-2`);
  const p3 = await seedBoard(request, `${label}-empty`);
  for (const p of [p1, p2, p3]) grant('owner', p.projectId);
  repoBind(p1.projectId); // A goes to DONE: a real merge needs the project's repository (ADR-0013 §1)
  const op = await engineLogin(request, 'operator');
  const ownerCtx = await pwRequest.newContext();
  const owner = await engineLogin(ownerCtx, 'owner');

  // P1: parent P with children A→B, plus X (canceled). A goes all the way to DONE.
  const { tasks } = await approvedDag(op, owner, p1.projectId, `${label} 家族`, FAMILY);
  expect((await command(op, tasks.X.id, 'cancel')).status).toBe(200);
  expect((await command(op, tasks.B.id, 'ready')).status).toBe(200); // BLOCKED on A
  // P2: approved HOLD + READY, and one DRAFT (not approved → not in scope).
  await heldTask(op, p2.projectId, `${label} 待放行`);
  await readyTask(op, p2.projectId, `${label} 可派工`);
  await op.post(`/projects/${p2.projectId}/tasks`, { title: `${label} 草稿`, capability: 'dev', acceptance_policy: 's1-default' });

  let pipe: Pipeline | undefined;
  try {
    pipe = startPipeline(tmpDir('p3-006'), [p1.projectId]);
    expect((await command(op, tasks.A.id, 'ready')).status).toBe(200);
    await approveMerge(owner, tasks.A.id, 150_000);
  } finally {
    stopPipeline(pipe);
  }

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/`);
  for (const p of [p1, p2, p3]) {
    const row = page.locator(`[data-testid=dashboard-project][data-project-id="${p.projectId}"]`);
    const exp = dbProgress(p.projectId);
    await expect(row, `project row ${p.projectId}`).toBeVisible({ timeout: 15_000 });
    await expect(row).toHaveAttribute('data-progress', exp.attr);
    await expect(row).toHaveAttribute('data-done', String(exp.done));
    await expect(row).toHaveAttribute('data-scope', String(exp.scope));
    for (const [state, n] of Object.entries(dbStateCounts(p.projectId))) {
      await expect(page.locator(`[data-testid=state-count][data-project-id="${p.projectId}"][data-state="${state}"]`),
        `${state} count equals the DB`).toHaveAttribute('data-count', String(n));
    }
  }
  // Explicit expectations: parent not double-counted, canceled excluded, empty scope N/A.
  expect(dbProgress(p1.projectId)).toEqual({ done: 1, scope: 2, attr: '0.5' });
  await expect(page.locator(`[data-testid=dashboard-project][data-project-id="${p3.projectId}"]`)).toContainText('N/A');
  const api1 = (await dashboard(op)).projects.find((x) => x.id === p1.projectId)!;
  expect([api1.progress, api1.progress_numerator, api1.progress_denominator]).toEqual([0.5, 1, 2]);
  await checkpoint(page, info, '01-global-view');

  // Filters (server-side): project, state, priority.
  await page.getByTestId('filter-project').selectOption(p2.projectId);
  await expect(page.getByTestId('dashboard-project')).toHaveCount(1);
  await expect(page.getByTestId('dashboard-project')).toHaveAttribute('data-project-id', p2.projectId);
  await page.getByTestId('filter-project').selectOption('');
  await page.getByTestId('filter-state').selectOption('HOLD');
  const withHold = [p1, p2, p3].filter((p) => (dbStateCounts(p.projectId).HOLD ?? 0) > 0).map((p) => p.projectId).sort();
  // The isolated stack is shared with other cases' projects, so the filtered list is checked per row, not by a fixed count:
  // exactly our projects that have HOLD work, and every row shown (ours or not) really has HOLD work in the DB.
  const shownIds = () => page.getByTestId('dashboard-project').evaluateAll((els) => els.map((e) => e.getAttribute('data-project-id')!).sort());
  // Wait for the filtered list to settle (pollUntil records nothing), then assert once: expect.poll would record each
  // intermediate try as a failed assertion in the evidence (GREEN run b3e643ae).
  const ours = (ids: string[]) => ids.filter((id) => [p1, p2, p3].some((p) => p.projectId === id));
  const settled = await pollUntil(async () => ours(await shownIds()), (ids) => JSON.stringify(ids) === JSON.stringify(withHold),
    { timeoutMs: 15_000, intervalMs: 500, message: 'HOLD filter shows exactly our projects with HOLD work' });
  expect(settled, 'HOLD filter shows exactly our projects with HOLD work').toEqual(withHold);
  const shown = await shownIds();
  for (const id of shown) expect(dbStateCounts(id).HOLD ?? 0, `project ${id} shown under the HOLD filter has HOLD work`).toBeGreaterThan(0);
  expect(shown, 'UI rows equal the server-side filter').toEqual((await dashboard(op, '?state=HOLD')).projects.map((x) => x.id).sort());
  await page.getByTestId('filter-state').selectOption('');
  await checkpoint(page, info, '02-filtered');

  // Into the DAG of P1: block reasons and edges are right (B no longer waits: A is DONE).
  await page.locator(`[data-testid=dashboard-project][data-project-id="${p1.projectId}"] a[data-testid=open-graph]`).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${p1.projectId}/graph$`));
  await expect(page.getByTestId('graph-node')).toHaveCount(4);
  await expect(page.locator(`[data-testid=graph-edge][data-from="${tasks.A.id}"][data-to="${tasks.B.id}"]`)).toHaveCount(1);
  await expect(page.locator(`[data-testid=graph-node][data-task-id="${tasks.B.id}"]`)).toHaveAttribute('data-blocked-by', '');
  await expect(page.getByTestId('graph-row'), 'keyboard-usable table alternative').toHaveCount(4);
  await checkpoint(page, info, '03-dag');

  // Change scope: approve one more P2 task → denominator follows, last updated moves.
  await page.goto(`${engineUrl()}/`);
  const row2 = page.locator(`[data-testid=dashboard-project][data-project-id="${p2.projectId}"]`);
  const before = dbProgress(p2.projectId);
  await heldTask(op, p2.projectId, `${label} 新增範圍`);
  await expect(row2).toHaveAttribute('data-scope', String(before.scope + 1), { timeout: 20_000 });
  await checkpoint(page, info, '04-scope-changed');

  // Isolation: someone without grants sees none of it.
  const outsider = await engineLogin(await pwRequest.newContext(), 'outsider');
  const od = await dashboard(outsider);
  expect(od.projects.filter((x) => [p1, p2, p3].some((p) => p.projectId === x.id)), 'outsider sees no project').toEqual([]);
  await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
    case_id: 'P3-006', p1: dbProgress(p1.projectId), p2: dbProgress(p2.projectId), p3: dbProgress(p3.projectId) }, null, 2) });
  await ownerCtx.dispose();
});
