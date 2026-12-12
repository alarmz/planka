// F2-007 活著但卡住 (FR-F2-007, owner W3, profile fake, mode ui). TDD RED until S2 lands (ADR-0011 §2, §3, §6, §7).
// Given fixture 持續 heartbeat 不送 progress
// When 經注入時鐘觸發 inactivity，停止及重試
// Then 辨識 stuck 非 offline，有限重試，保留原 attempts
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, observeFor, pollUntil, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import {
  advanceClock, agentById, attemptsOf, clockReset, readyTask, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir,
} from '../support/s2';

test('F2-007 | 活著但卡住', {
  annotation: [{ type: 'case_id', description: 'F2-007' }, { type: 'requirement_id', description: 'FR-F2-007' }],
}, async ({ page, request }, info) => {
  test.setTimeout(360_000);
  const label = `F2-007-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const dir = tmpDir('f2-007');
  const W = registerFleetAgent(dir, 'codex-mis', [seeded.projectId]);
  // inactivity 120 s (lease 60 s, heartbeat 5 s): only the injected clock can make it fire within ~40 s of real time.
  const task = await readyTask(op, seeded.projectId, `${label} 卡住`, { retry_budget: 2, deadlines: { inactivity_s: 120, total_s: 3600 } });

  try {
    startFleetRunner(W, 'hang', { graceS: 3 });
    await pollUntil(() => op.task(task.id), (t) => t.state === 'RUNNING', { timeoutMs: 60_000, message: 'attempt 1 RUNNING' });
    const t0 = Date.now();
    await advanceClock(130);
    expect((await agentById(op, W.agentId)).state, 'stuck agent is alive (busy/idle), not offline').toMatch(/^(busy|idle|online)$/);
    // Stuck detected: attempt 1 stopped as no_progress; the agent was alive the whole time (busy, never offline).
    const a1 = await pollUntil(async () => attemptsOf(task.id), (a) => a.length >= 1 && a[0].state === 'failed',
      { timeoutMs: 60_000, message: 'attempt 1 stopped for no progress' });
    expect(Date.now() - t0, 'fired by the injected clock, before 120 s of real time').toBeLessThan(110_000);
    expect(a1[0].failure_class, 'classified stuck, not lease loss').toBe('no_progress');
    expect((await agentById(op, W.agentId)).state, 'agent alive').not.toMatch(/offline|quarantined|auth_required/);

    // Limited retry: a second attempt (new seq) starts automatically, gets stuck too, then the budget (2) is spent.
    await pollUntil(async () => attemptsOf(task.id), (a) => a.length === 2 && a[1].state === 'running',
      { timeoutMs: 60_000, message: 'attempt 2 started (retry 1 of budget 2)' });
    await advanceClock(130);
    const final = await pollUntil(() => op.task(task.id), (t) => t.state === 'NEEDS_ATTENTION',
      { timeoutMs: 60_000, message: 'budget exhausted → NEEDS_ATTENTION (no endless loop)' });
    const all = attemptsOf(task.id);
    expect(all.map((a) => [a.seq, a.state, a.failure_class]), 'both attempts kept, in order').toEqual([[1, 'failed', 'no_progress'], [2, 'failed', 'no_progress']]);
    await observeFor(async () => attemptsOf(task.id).length, (n) => n === 2, { durationMs: 8_000, intervalMs: 2_000, message: 'no third attempt' });

    await webLogin(page, 'operator');
    await page.goto(taskPageUrl(seeded.projectId, task.id));
    await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'NEEDS_ATTENTION');
    const rows = page.getByTestId('attempt-row');
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toHaveAttribute('data-failure-class', 'no_progress');
    await expect(rows.nth(1)).toHaveAttribute('data-failure-class', 'no_progress');
    await checkpoint(page, info, '01-stuck-twice-attention');
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'F2-007', task_id: task.id, attempts: all, final: final.state }, null, 2) });
  } finally {
    clockReset();
    stopFleetRunner(W);
  }
});
