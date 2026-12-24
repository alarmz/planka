// PM2-001 任務頁：預設依狀態分組、切換到 Agent 分組、1024px 不橫向捲動 (PM-2 R1, R4, R11; ADR-0028; extension case, not in the
// frozen catalog: dev regression).
// Given operator 有權限的專案裡有草稿 2 個、暫停 1 個、可派工 2 個任務，其中一個可派工任務指定給某個 agent
// When operator 從上方選單進「任務」，再把分組切換成 Agent，再把視窗縮到 1024px
// Then 預設依狀態分組、各組依流程順序，每組標題的數字等於該組的任務數（與 GET /tasks 的 groups 相同）；
//      Agent 分組時每個 agent 一組，沒有 agent 的任務在最後一組「未指定」；1024px 寬時沒有整頁橫向捲動
import { test, expect, checkpoint } from '../support/fixtures';
import { draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { heldTask, readyTask, registerFleetAgent, tmpDir } from '../support/s2';
import type { Page } from '@playwright/test';

const FLOW = ['DRAFT', 'WAIT_APPROVAL', 'HOLD', 'BLOCKED', 'READY', 'LEASED', 'RUNNING', 'RECOVERY_PENDING', 'REVIEW_QUEUED', 'REVIEWING',
  'VALIDATION_QUEUED', 'VALIDATING', 'MERGE_PENDING', 'DONE', 'NEEDS_ATTENTION', 'FAILED', 'CANCEL_REQUESTED', 'CANCELED'];
type Group = { key: string; label: string; count: number };
type TaskList = { items: { id: string }[]; total: number; groups: Group[] };

const group = (page: Page, key: string) => page.locator(`[data-testid=task-group][data-group-key="${key}"]`);
const rowsOf = (page: Page, key: string) => page.locator('tbody', { has: group(page, key) }).getByTestId('task-row');
const groupKeys = (page: Page) => page.getByTestId('task-group').evaluateAll((els) => els.map((e) => e.getAttribute('data-group-key')!));

test('PM2-001 | 任務頁：依狀態與依 Agent 分組', {
  annotation: [{ type: 'case_id', description: 'PM2-001' }, { type: 'requirement_id', description: 'PM2-R1' },
    { type: 'requirement_id', description: 'PM2-R4' }, { type: 'requirement_id', description: 'PM2-R11' }],
}, async ({ page, request }, info) => {
  test.setTimeout(300_000);
  const label = `PM2-001-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const agent = registerFleetAgent(tmpDir('pm2-001'), 'claude-ai01', [seeded.projectId], ['dev']); // registered, no runner: nothing gets claimed
  await draftTask(op, seeded.projectId, `${label} 草稿一`);
  await draftTask(op, seeded.projectId, `${label} 草稿二`);
  await heldTask(op, seeded.projectId, `${label} 暫停`);
  const pinned = await readyTask(op, seeded.projectId, `${label} 指定給 agent`, { pinned_agent: agent.agentId });
  await readyTask(op, seeded.projectId, `${label} 沒有指定`);

  // R1: from the menu; every project the operator has a grant on; grouped by state; header number = tasks of that group
  await webLogin(page, 'operator');
  await page.getByTestId('nav-tasks').click();
  await expect(page).toHaveURL(new RegExp(`${engineUrl()}/tasks$`));
  const list = page.getByTestId('tasks-list');
  await expect(list).toHaveAttribute('data-group', 'state');
  const all = await op.ok<TaskList>('/tasks?group_by=state&limit=50');
  expect(all.groups.length, 'precondition: the operator sees tasks').toBeGreaterThan(0);
  await expect(page.getByTestId('tasks-total')).toHaveAttribute('data-count', String(all.total));
  for (const g of all.groups) {
    await expect(group(page, g.key), `group ${g.key}`).toHaveAttribute('data-count', String(g.count));
    await expect(group(page, g.key).getByTestId('task-group-count')).toHaveText(String(g.count));
  }
  expect(all.groups.reduce((n, g) => n + g.count, 0), 'the group numbers add up to the total').toBe(all.total);
  const keys = await groupKeys(page);
  expect(keys, 'groups in flow order').toEqual(FLOW.filter((s) => keys.includes(s)));
  await checkpoint(page, info, '01-all-projects');

  // R1 on one project, where every row is loaded: the rows under a header are exactly its number
  await page.goto(`${engineUrl()}/tasks?project_id=${seeded.projectId}`);
  await expect(page.getByTestId('tasks-total')).toHaveText('共 5 個任務');
  expect(await groupKeys(page)).toEqual(['DRAFT', 'HOLD', 'READY']);
  for (const [state, n] of [['DRAFT', 2], ['HOLD', 1], ['READY', 2]] as const) {
    await expect(group(page, state)).toHaveAttribute('data-count', String(n));
    await expect(rowsOf(page, state)).toHaveCount(n);
  }
  await expect(group(page, 'DRAFT').getByTestId('task-group-label'), 'the state is text, not only a colour').toHaveText('草稿');
  await expect(page.locator(`[data-testid=task-row][data-task-id="${pinned.id}"]`)).toHaveAttribute('data-state', 'READY');

  // R4: one group per agent; tasks without an agent in the last group 「未指定」
  await page.getByTestId('tasks-group').selectOption('agent');
  await expect(page).toHaveURL(/[?&]group=agent(&|$)/);
  await expect(list).toHaveAttribute('data-group', 'agent');
  expect(await groupKeys(page)).toEqual([agent.agentId, 'none']);
  await expect(group(page, agent.agentId)).toHaveAttribute('data-count', '1');
  await expect(rowsOf(page, agent.agentId)).toHaveCount(1);
  await expect(rowsOf(page, agent.agentId).first()).toHaveAttribute('data-task-id', pinned.id);
  await expect(group(page, agent.agentId).getByTestId('task-group-label')).toContainText('claude-ai01');
  await expect(group(page, 'none').getByTestId('task-group-label')).toHaveText('未指定');
  await expect(group(page, 'none')).toHaveAttribute('data-count', '4');
  await expect(rowsOf(page, 'none')).toHaveCount(4);
  await checkpoint(page, info, '02-by-agent');

  // R11: no horizontal page scroll at 1024px, with the default columns and with every column on
  await page.setViewportSize({ width: 1024, height: 900 });
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  await page.waitForTimeout(300);
  expect(await overflow(), '1024px, default columns').toBeLessThanOrEqual(0);
  await page.getByTestId('tasks-columns').click();
  for (const c of ['created_at', 'capability', 'wait_reason']) await page.locator(`[data-testid=column-option][data-value="${c}"]`).check();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  expect(await overflow(), '1024px, every column').toBeLessThanOrEqual(0);
  await checkpoint(page, info, '03-1024px');
});
