// F2-010 429 與 retry budget (FR-F2-010, owner W2, profile fake, mode ui). TDD RED until S2 lands (ADR-0011 §2, §7).
// Given fixture 返回 429/Retry-After
// When 觸發多次失敗、推進時鐘
// Then 尊重退避、有限次數，耗盡後 attention
import { test, expect, checkpoint } from '../support/fixtures';
import { dbq, engineLogin, observeFor, pollUntil, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import {
  advanceClock, attemptsOf, attentions, clockReset, readyTask, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir,
} from '../support/s2';

/** Seconds between the latest attempt's end and the task's not_before (same Engine clock). */
function backoffOf(taskId: string): number {
  const r = dbq<{ s: number | null }>(
    `select extract(epoch from t.not_before - a.finished_at)::float s from engine.tasks t
     join lateral (select finished_at from engine.attempts where task_id = t.id order by seq desc limit 1) a on true where t.id = $1`, [taskId]);
  return Number(r[0]?.s);
}

test('F2-010 | 429 與 retry budget', {
  annotation: [{ type: 'case_id', description: 'F2-010' }, { type: 'requirement_id', description: 'FR-F2-010' }],
}, async ({ page, request }, info) => {
  test.setTimeout(420_000);
  const label = `F2-010-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const dir = tmpDir('f2-010');
  const W = registerFleetAgent(dir, 'codex-alarmchang', [seeded.projectId]);
  const task = await readyTask(op, seeded.projectId, `${label} 429`, { retry_budget: 3 });

  try {
    startFleetRunner(W, 'rate_limit', { fakeEnv: { CC_FAKE_RETRY_AFTER: '45' } });

    // Attempt 1 → 429 with Retry-After 45 s: back to READY with not_before ≈ max(45, 30) (+0–10 % jitter).
    await pollUntil(async () => attemptsOf(task.id), (a) => a.length === 1 && a[0].state === 'failed',
      { timeoutMs: 60_000, message: 'attempt 1 failed with 429' });
    expect(attemptsOf(task.id)[0].failure_class).toBe('provider_429');
    const t1 = await pollUntil(() => op.task(task.id), (t) => t.state === 'READY' && !!t.not_before,
      { timeoutMs: 15_000, message: 'task READY with a backoff time' });
    const b1 = backoffOf(task.id);
    expect(b1, `backoff 1 respects Retry-After 45 s (got ${b1})`).toBeGreaterThanOrEqual(45);
    expect(b1).toBeLessThanOrEqual(45 * 1.1 + 1);
    expect(t1.wait_reason).toBe('retry_backoff');

    await webLogin(page, 'operator');
    await page.goto(taskPageUrl(seeded.projectId, task.id));
    await expect(page.getByTestId('retry-at'), 'UI shows when the next try is allowed').toHaveAttribute('data-at', /^\d{4}-\d\d-\d\dT/);
    await expect(page.getByTestId('wait-reason')).toHaveAttribute('data-reason', 'retry_backoff');
    await checkpoint(page, info, '01-backoff-after-429');

    // Before the backoff ends nothing runs, although the agent is idle and polling.
    await observeFor(async () => attemptsOf(task.id).length, (n) => n === 1,
      { durationMs: 12_000, intervalMs: 2_000, message: 'backoff respected (no early retry)' });

    // Advance past it → attempt 2 → 429 again → backoff grows to max(45, 120).
    await advanceClock(60);
    await pollUntil(async () => attemptsOf(task.id), (a) => a.length === 2 && a[1].state === 'failed',
      { timeoutMs: 60_000, message: 'attempt 2 ran after the backoff and failed with 429' });
    await pollUntil(() => op.task(task.id), (t) => t.state === 'READY', { timeoutMs: 15_000, message: 'READY again' });
    const b2 = backoffOf(task.id);
    expect(b2, `backoff 2 is the 120 s step (got ${b2})`).toBeGreaterThanOrEqual(120);
    expect(b2).toBeLessThanOrEqual(120 * 1.1 + 1);

    // Attempt 3 is the last of the budget (3) → NEEDS_ATTENTION + attention; no 4th try.
    await advanceClock(140);
    const final = await pollUntil(() => op.task(task.id), (t) => t.state === 'NEEDS_ATTENTION',
      { timeoutMs: 60_000, message: 'budget exhausted → NEEDS_ATTENTION' });
    const all = attemptsOf(task.id);
    expect(all.map((a) => [a.seq, a.failure_class]), 'three attempts kept').toEqual([[1, 'provider_429'], [2, 'provider_429'], [3, 'provider_429']]);
    await advanceClock(60);
    await observeFor(async () => attemptsOf(task.id).length, (n) => n === 3,
      { durationMs: 10_000, intervalMs: 2_000, message: 'no attempt beyond the budget, even after more time' });
    const alert = await pollUntil(() => attentions(op), (xs) => xs.some((x) => x.dedup_key === `task:${task.id}:retry_budget_exhausted`),
      { timeoutMs: 15_000, message: 'attention raised for the exhausted budget' });

    await page.reload();
    await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'NEEDS_ATTENTION');
    await expect(page.getByTestId('attempt-row')).toHaveCount(3);
    await checkpoint(page, info, '02-budget-exhausted');
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'F2-010', task_id: task.id, backoff_s: [b1, b2], attempts: all, final: final.state,
      attention: alert.find((x) => x.dedup_key.endsWith(':retry_budget_exhausted'))?.id }, null, 2) });
  } finally {
    clockReset();
    stopFleetRunner(W);
  }
});
