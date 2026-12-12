// F2-001 八個 agent 並行 (FR-F2-001, owner W2, profile fake, mode ui). TDD RED until S2 lands (ADR-0011).
// Given 8 隔離 fixture workers、至少 16 ready tasks
// When 派工、同時觀察 8 個 active、完成第一波
// Then 每 agent 一 active，每 task 唯一，剩餘任務正確排隊再派
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, checkpoint } from '../support/fixtures';
import { dbq, engineLogin, engineUrl, pollUntil, seedBoard, webLogin } from '../support/s1';
import {
  activeAttemptsByTask, activeLeasesByAgent, AGENT_USERS, agents, FleetAgent, readyTask, registerFleetAgent,
  startFleetRunner, stopFleetRunner, tmpDir,
} from '../support/s2';

test('F2-001 | 八個 agent 並行', {
  annotation: [{ type: 'case_id', description: 'F2-001' }, { type: 'requirement_id', description: 'FR-F2-001' }],
}, async ({ page, request }, info) => {
  test.setTimeout(420_000);
  const label = `F2-001-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const dir = tmpDir('f2-001');
  const barrier = path.join(dir, 'wave1.open');
  const fleet: FleetAgent[] = AGENT_USERS.map((u) => registerFleetAgent(dir, u, [seeded.projectId]));
  const ids = fleet.map((a) => a.agentId);
  const tasks = [];
  for (let i = 0; i < 16; i++) tasks.push(await readyTask(op, seeded.projectId, `${label} 任務 ${String(i + 1).padStart(2, '0')}`));
  const taskIds = tasks.map((t) => t.id);

  try {
    for (const a of fleet) startFleetRunner(a, 'barrier', { barrier });

    // Wave 1: exactly 8 RUNNING, one per agent, each task at most once; the other 8 stay READY (queued).
    const wave1 = await pollUntil(async () => Promise.all(taskIds.map((id) => op.task(id))),
      (ts) => ts.filter((t) => t.state === 'RUNNING').length === 8,
      { timeoutMs: 90_000, message: '8 tasks RUNNING at the same time (one per agent)' });
    expect(wave1.filter((t) => t.state === 'READY'), 'the other 8 tasks wait READY').toHaveLength(8);
    const perTask = activeAttemptsByTask(taskIds);
    expect([...perTask.values()].every((n) => n === 1), `≤1 active attempt per task: ${JSON.stringify([...perTask])}`).toBe(true);
    expect(perTask.size, '8 tasks hold an active attempt').toBe(8);
    const perAgent = activeLeasesByAgent(ids);
    expect(perAgent.size, 'all 8 agents hold a lease').toBe(8);
    expect([...perAgent.values()].every((n) => n === 1), 'exactly one active lease per agent').toBe(true);

    const fleetApi = await agents(op);
    const ours = fleetApi.filter((a) => ids.includes(a.id));
    expect(ours.map((a) => a.state).sort(), 'GET /agents: all 8 busy').toEqual(Array(8).fill('busy'));
    expect(new Set(ours.map((a) => a.current_attempt_id)).size, 'distinct current attempts').toBe(8);

    await webLogin(page, 'operator');
    await page.goto(`${engineUrl()}/agents`);
    for (const id of ids) {
      await expect(page.locator(`[data-testid="agent-row"][data-agent-id="${id}"]`), `fleet UI row for ${id}`)
        .toHaveAttribute('data-state', 'busy');
    }
    await checkpoint(page, info, '01-eight-busy');

    // Finish wave 1; the queued 8 are dispatched next, still one per agent, never a task twice.
    fs.writeFileSync(barrier, 'open');
    const done = await pollUntil(async () => Promise.all(taskIds.map((id) => op.task(id))),
      (ts) => ts.every((t) => t.state === 'REVIEW_QUEUED'),
      { timeoutMs: 180_000, message: 'all 16 tasks finished (REVIEW_QUEUED)' });
    expect(done.every((t) => t.state !== 'DONE'), 'never DONE in fake profile').toBe(true);

    const att = dbq<{ task_id: string; n: number; ok: number }>(
      "select task_id::text, count(*)::int n, count(*) filter (where state = 'succeeded')::int ok from engine.attempts where task_id = any($1::uuid[]) group by task_id",
      [taskIds]);
    expect(att, 'every task has attempts').toHaveLength(16);
    expect(att.every((r) => r.n === 1 && r.ok === 1), `each task ran exactly once: ${JSON.stringify(att)}`).toBe(true);
    const perAgentTotal = dbq<{ agent_id: string; n: number }>(
      'select agent_id::text, count(*)::int n from engine.attempts where task_id = any($1::uuid[]) group by agent_id', [taskIds]);
    expect(perAgentTotal.reduce((s, r) => s + r.n, 0), '16 attempts over the fleet').toBe(16);
    const overlap = dbq<{ n: number }>(
      `select count(*)::int n from engine.attempts a join engine.attempts b on a.agent_id = b.agent_id and a.id < b.id
       where a.task_id = any($1::uuid[]) and b.task_id = any($1::uuid[])
         and tstzrange(a.started_at, a.finished_at) && tstzrange(b.started_at, b.finished_at)`, [taskIds]);
    expect(overlap[0].n, 'no agent ever ran two attempts at the same time').toBe(0);

    await page.goto(`${engineUrl()}/agents`);
    for (const id of ids) {
      await expect(page.locator(`[data-testid="agent-row"][data-agent-id="${id}"]`)).toHaveAttribute('data-state', /^(idle|online)$/);
    }
    await checkpoint(page, info, '02-wave2-done-idle');
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'F2-001', agents: ids, tasks: taskIds, attempts_per_agent: perAgentTotal }, null, 2) });
  } finally {
    for (const a of fleet) stopFleetRunner(a);
  }
});
