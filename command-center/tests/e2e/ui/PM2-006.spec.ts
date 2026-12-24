// PM2-006 總覽的狀態數字連到任務頁 (PM-2 R13; extension case, not in the frozen catalog: dev regression).
// Given 一個專案有兩個受阻的任務（都在等同一個前置任務）
// When operator 在總覽頁點該專案的「受阻 2」
// Then 進到任務頁，網址是 /tasks?project_id=…&state=BLOCKED，「專案」與「狀態：受阻」兩個篩選已套用，清單只有那兩個受阻的任務
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, pollUntil, seedBoard, webLogin } from '../support/s1';
import { command } from '../support/s2';
import { approvedDag, dashboard, grant, type Proposal } from '../support/s3';
import { request as pwRequest } from '@playwright/test';

const PROPOSAL: Proposal = { tasks: [
  { key: 'A', title: 'PM2-006 前置任務', capability: 'dev', priority: 1, requirement_ids: ['REQ-1'], depends_on: [] },
  { key: 'B', title: 'PM2-006 後續任務一', capability: 'dev', priority: 2, requirement_ids: ['REQ-2'], depends_on: ['A'] },
  { key: 'C', title: 'PM2-006 後續任務二', capability: 'dev', priority: 2, requirement_ids: ['REQ-3'], depends_on: ['A'] },
] };

test('PM2-006 | 總覽的狀態數字連到任務頁', {
  annotation: [{ type: 'case_id', description: 'PM2-006' }, { type: 'requirement_id', description: 'PM2-R13' }],
}, async ({ page, request }, info) => {
  test.setTimeout(300_000);
  const seeded = await seedBoard(request, `PM2-006-${Date.now()}`);
  grant('owner', seeded.projectId);
  const op = await engineLogin(request, 'operator');
  const owner = await engineLogin(await pwRequest.newContext(), 'owner');
  const { tasks } = await approvedDag(op, owner, seeded.projectId, 'PM2-006 規格', PROPOSAL);
  for (const t of [tasks.B, tasks.C]) expect((await command(op, t.id, 'ready')).status).toBe(200); // A is not done: B and C wait on it
  await pollUntil(() => dashboard(op, `?project_id=${seeded.projectId}`), (d) => d.projects[0]?.counts.BLOCKED === 2,
    { timeoutMs: 30_000, message: 'precondition: the project has two BLOCKED tasks' });

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/`);
  const blocked = page.locator(`[data-testid=state-count][data-project-id="${seeded.projectId}"][data-state="BLOCKED"]`);
  await expect(blocked).toHaveText('受阻 2');
  await expect(blocked, 'the number is a link').toHaveAttribute('href', `/tasks?project_id=${seeded.projectId}&state=BLOCKED`);
  await checkpoint(page, info, '01-overview');
  await blocked.click();

  await expect(page).toHaveURL(`${engineUrl()}/tasks?project_id=${seeded.projectId}&state=BLOCKED`);
  await expect(page.locator('[data-testid=filter-chip][data-field=state]')).toContainText('狀態：受阻');
  await expect(page.locator('[data-testid=filter-chip][data-field=project_id]')).toContainText('專案：');
  const rows = page.getByTestId('task-row');
  await expect(rows).toHaveCount(2);
  expect((await rows.evaluateAll((els) => els.map((e) => e.getAttribute('data-task-id')!))).sort()).toEqual([tasks.B.id, tasks.C.id].sort());
  expect(await rows.evaluateAll((els) => els.map((e) => e.getAttribute('data-state')))).toEqual(['BLOCKED', 'BLOCKED']);
  await expect(page.getByTestId('tasks-total')).toHaveText('共 2 個任務');
  await checkpoint(page, info, '02-tasks-filtered');

  // back returns to the overview (the link is a normal navigation)
  await page.goBack();
  await expect(page).toHaveURL(`${engineUrl()}/`);
  await expect(blocked).toBeVisible();
});
