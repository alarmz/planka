// F2-004 drain/disable (FR-F2-004, owner W3, profile fake, mode ui). TDD RED until S2 lands (ADR-0011 §4).
// Given 一 worker 正在工作，另有 ready task
// When drain、完成目前工作，再 enable
// Then 不中斷現有工作、不領新任務、enable 後可領
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, observeFor, pollUntil, seedBoard, webLogin } from '../support/s1';
import {
  agentById, attemptsOf, grantFleetAdmin, readyTask, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir,
} from '../support/s2';

test('F2-004 | drain/disable', {
  annotation: [{ type: 'case_id', description: 'F2-004' }, { type: 'requirement_id', description: 'FR-F2-004' }],
}, async ({ page, request }, info) => {
  test.setTimeout(300_000);
  const label = `F2-004-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  grantFleetAdmin();
  const op = await engineLogin(request, 'operator');
  const dir = tmpDir('f2-004');
  const barrier = path.join(dir, 'release');
  const W = registerFleetAgent(dir, 'claude-mis', [seeded.projectId]);
  const first = await readyTask(op, seeded.projectId, `${label} 進行中`);

  try {
    startFleetRunner(W, 'barrier', { barrier });
    await pollUntil(() => op.task(first.id), (t) => t.state === 'RUNNING', { timeoutMs: 60_000, message: 'first task RUNNING' });
    const second = await readyTask(op, seeded.projectId, `${label} 等待中`);

    // Drain through the fleet UI.
    await webLogin(page, 'operator');
    await page.goto(`${engineUrl()}/agents`);
    const row = page.locator(`[data-testid="agent-row"][data-agent-id="${W.agentId}"]`);
    await expect(row).toHaveAttribute('data-state', 'busy');
    await row.getByTestId('agent-drain').click();
    await expect(row, 'UI shows draining').toHaveAttribute('data-state', 'draining');
    await checkpoint(page, info, '01-draining');
    expect((await agentById(op, W.agentId)).state).toBe('draining');

    // Current work is not interrupted: same attempt keeps running, then finishes successfully.
    const running = attemptsOf(first.id);
    expect(running.map((a) => a.state), 'attempt still running after drain').toEqual(['running']);
    fs.writeFileSync(barrier, 'open');
    await pollUntil(() => op.task(first.id), (t) => t.state === 'REVIEW_QUEUED', { timeoutMs: 60_000, message: 'in-flight work completed' });
    expect(attemptsOf(first.id).map((a) => [a.id, a.state]), 'the same attempt succeeded (not restarted)')
      .toEqual([[running[0].id, 'succeeded']]);

    // Drained: no new work although a READY task waits and the runner keeps polling.
    await observeFor(() => op.task(second.id), (t) => t.state === 'READY',
      { durationMs: 12_000, intervalMs: 2_000, message: 'drained agent takes no new task' });
    expect(attemptsOf(second.id)).toHaveLength(0);
    await page.reload();
    await expect(row).toHaveAttribute('data-state', 'draining');

    // Enable → the waiting task is claimed.
    await row.getByTestId('agent-enable').click();
    await expect(row).not.toHaveAttribute('data-state', 'draining');
    await pollUntil(() => op.task(second.id), (t) => t.state === 'REVIEW_QUEUED', { timeoutMs: 60_000, message: 'enabled agent took the waiting task' });
    expect(attemptsOf(second.id).map((a) => a.agent_id)).toEqual([W.agentId]);
    await page.reload();
    await checkpoint(page, info, '02-enabled-and-claimed');

    // Disable (API, fleet_admin): an idle disabled agent takes nothing either.
    const dis = await op.post(`/agents/${W.agentId}/commands`, { command: 'disable', reason: 'F2-004 disable check' });
    expect(dis.status, 'disable accepted').toBe(200);
    const third = await readyTask(op, seeded.projectId, `${label} 停用後`);
    await observeFor(() => op.task(third.id), (t) => t.state === 'READY',
      { durationMs: 10_000, intervalMs: 2_000, message: 'disabled agent takes no task' });
    await page.reload();
    await expect(row).toHaveAttribute('data-state', 'disabled');
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'F2-004', agent: W.agentId, in_flight_task: first.id, waiting_task: second.id }, null, 2) });
  } finally {
    stopFleetRunner(W);
  }
});
