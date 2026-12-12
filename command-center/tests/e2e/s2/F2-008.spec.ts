// F2-008 長時間正常測試 (FR-F2-008, owner W3, profile fake, mode ui). TDD RED until S2 lands (ADR-0011 §2, §3, §6).
// Given fixture 長測試宣告進度及合理 timeout
// When 執行超過一般 inactivity interval
// Then 有效子階段不誤判，總 deadline 仍受控
import { test, expect, checkpoint } from '../support/fixtures';
import { dbq, engineLogin, observeFor, pollUntil, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import {
  advanceClock, attemptsOf, clockReset, readyTask, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir,
} from '../support/s2';

test('F2-008 | 長時間正常測試', {
  annotation: [{ type: 'case_id', description: 'F2-008' }, { type: 'requirement_id', description: 'FR-F2-008' }],
}, async ({ page, request }, info) => {
  test.setTimeout(420_000);
  const label = `F2-008-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const dir = tmpDir('f2-008');
  const L = registerFleetAgent(dir, 'claude-ai01', [seeded.projectId]);
  const D = registerFleetAgent(dir, 'codex-ai01', [seeded.projectId]);

  try {
    // Part 1: a long run that reports a sub-step every second. Engine time moves 160 s (> inactivity 60 s) while it runs.
    const long = await readyTask(op, seeded.projectId, `${label} 長測試`, { pinned_agent: L.agentId, deadlines: { inactivity_s: 60, total_s: 3600 } });
    startFleetRunner(L, 'long_task', { fakeEnv: { CC_FAKE_STEPS: '75', CC_FAKE_TICK: '1' } });
    await pollUntil(() => op.task(long.id), (t) => t.state === 'RUNNING', { timeoutMs: 60_000, message: 'long task RUNNING' });
    await advanceClock(160);
    const midway = attemptsOf(long.id);
    expect(midway.map((a) => a.state), 'progressing run not judged stuck while engine time passed inactivity').toEqual(['running']);
    const done = await pollUntil(() => op.task(long.id), (t) => t.state === 'REVIEW_QUEUED',
      { timeoutMs: 150_000, message: 'long task completed normally' });
    const a1 = attemptsOf(long.id);
    expect(a1.map((a) => [a.state, a.failure_class]), 'one attempt, succeeded, never stopped').toEqual([['succeeded', null]]);
    const steps = dbq<{ n: number }>("select count(*)::int n from engine.attempt_events where attempt_id = $1 and kind in ('tool_start','tool_end','progress')", [a1[0].id])[0].n;
    expect(steps, 'sub-steps recorded as progress').toBeGreaterThanOrEqual(75);

    // Part 2: the total deadline still applies to a run that keeps reporting progress forever.
    const endless = await readyTask(op, seeded.projectId, `${label} 超過總時限`,
      { pinned_agent: D.agentId, deadlines: { inactivity_s: 60, total_s: 120 } });
    startFleetRunner(D, 'long_task', { fakeEnv: { CC_FAKE_STEPS: '100000', CC_FAKE_TICK: '1' }, graceS: 3 });
    await pollUntil(() => op.task(endless.id), (t) => t.state === 'RUNNING', { timeoutMs: 60_000, message: 'endless task RUNNING' });
    await advanceClock(130);
    const stopped = await pollUntil(() => op.task(endless.id), (t) => t.state === 'NEEDS_ATTENTION',
      { timeoutMs: 60_000, message: 'total deadline enforced → NEEDS_ATTENTION' });
    expect(attemptsOf(endless.id).map((a) => [a.state, a.failure_class]), 'stopped as deadline_exceeded').toEqual([['failed', 'deadline_exceeded']]);
    await observeFor(async () => attemptsOf(endless.id).length, (n) => n === 1,
      { durationMs: 8_000, intervalMs: 2_000, message: 'deadline overrun is not retried automatically' });

    await webLogin(page, 'operator');
    await page.goto(taskPageUrl(seeded.projectId, long.id));
    await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'REVIEW_QUEUED');
    await checkpoint(page, info, '01-long-run-succeeded');
    await page.goto(taskPageUrl(seeded.projectId, endless.id));
    await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'NEEDS_ATTENTION');
    await expect(page.getByTestId('attempt-row')).toHaveAttribute('data-failure-class', 'deadline_exceeded');
    await checkpoint(page, info, '02-deadline-enforced');
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'F2-008', long_task: long.id, long_state: done.state, progress_events: steps, endless_task: endless.id, endless_state: stopped.state }, null, 2) });
  } finally {
    clockReset();
    stopFleetRunner(L);
    stopFleetRunner(D);
  }
});
