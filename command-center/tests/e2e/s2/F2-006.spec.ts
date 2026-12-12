// F2-006 heartbeat 遺失與 fencing (FR-F2-006, owner W2, profile fake, mode ui). TDD RED until S2 lands (ADR-0011 §2, §6, §8).
// Given runner 有 active lease
// When 隔離網路至 expiry，嘗試舊 epoch finish，再恢復
// Then 顯示 recovery/attention；舊 epoch 拒絕；確認停止前不重派
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, checkpoint } from '../support/fixtures';
import { dbq, EngineApi, engineLogin, observeFor, pollUntil, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import {
  advanceClock, attemptsOf, clockReset, heal, partition, readyTask, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir,
} from '../support/s2';

test('F2-006 | heartbeat 遺失與 fencing', {
  annotation: [{ type: 'case_id', description: 'F2-006' }, { type: 'requirement_id', description: 'FR-F2-006' }],
}, async ({ page, request }, info) => {
  test.setTimeout(360_000);
  const label = `F2-006-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const dir = tmpDir('f2-006');
  const barrier = path.join(dir, 'release');
  const W = registerFleetAgent(dir, 'codex-ai02', [seeded.projectId]);
  const spare = registerFleetAgent(dir, 'claude-ai02', [seeded.projectId]);
  const task = await readyTask(op, seeded.projectId, `${label} 失聯`);

  try {
    startFleetRunner(W, 'barrier', { barrier, viaProxy: true });
    await pollUntil(() => op.task(task.id), (t) => t.state === 'RUNNING', { timeoutMs: 60_000, message: 'task RUNNING on W' });
    const [a1] = attemptsOf(task.id);
    expect(a1.agent_id).toBe(W.agentId);
    startFleetRunner(spare, 'barrier', { barrier }); // an idle, eligible agent that must NOT get the task early

    // Cut W's network, then move the Engine clock past the lease (60 s) → sweeper: lease lost → RECOVERY_PENDING.
    partition(W);
    await advanceClock(80);
    await pollUntil(() => op.task(task.id), (t) => t.state === 'RECOVERY_PENDING',
      { timeoutMs: 30_000, message: 'lease expiry → RECOVERY_PENDING' });
    expect(attemptsOf(task.id).map((a) => [a.id, a.state, a.failure_class])).toEqual([[a1.id, 'recovery_pending', 'lease_lost']]);

    await webLogin(page, 'operator');
    await page.goto(taskPageUrl(seeded.projectId, task.id));
    await expect(page.getByTestId('task-state'), 'UI shows recovery').toHaveAttribute('data-state', 'RECOVERY_PENDING');
    await expect(page.getByTestId('attempt-row')).toHaveAttribute('data-state', 'recovery_pending');
    await checkpoint(page, info, '01-recovery-pending');

    // A finish with the old epoch (runner identity) is refused and changes nothing.
    const runnerApi = new EngineApi(request);
    const stale = await runnerApi.call('POST', `/attempts/${a1.id}/finish`, {
      idempotent: true, headers: { Authorization: `Bearer ${fs.readFileSync(W.tokenFile, 'utf8').trim()}` },
      data: { epoch: a1.lease_epoch, fencing_token: 'stale-holder', exit_code: 0, head_sha: null } });
    expect(stale.status, 'stale epoch finish → 409').toBe(409);
    expect(stale.body.code).toBe('version_conflict');
    expect(attemptsOf(task.id).map((a) => a.state), 'stale finish had no effect').toEqual(['recovery_pending']);
    expect((await op.task(task.id)).state).toBe('RECOVERY_PENDING');

    // While W may still be running, nothing is re-dispatched — even with an idle eligible agent.
    await observeFor(async () => attemptsOf(task.id).length, (n) => n === 1,
      { durationMs: 15_000, intervalMs: 2_000, message: 'no re-dispatch before the old worker confirmed it stopped' });

    // Restore: provider ends, W reconnects, gets fenced (409), confirms stop → safe recovery → new epoch.
    fs.writeFileSync(barrier, 'open');
    heal(W);
    const done = await pollUntil(() => op.task(task.id), (t) => t.state === 'REVIEW_QUEUED',
      { timeoutMs: 120_000, message: 'recovered and re-run after the stop was confirmed' });
    const all = attemptsOf(task.id);
    expect(all, 'old attempt kept, one new attempt').toHaveLength(2);
    expect(all[0].state, 'old attempt never became a success').not.toBe('succeeded');
    expect(all[1].state).toBe('succeeded');
    expect(all[1].lease_epoch, 'new epoch strictly greater').toBeGreaterThan(all[0].lease_epoch);
    // Same clock for both rows (outbox.created_at), compared in SQL, so the injected offset cannot fake the order.
    const order = dbq<{ reported: boolean; leased: boolean; after: boolean }>(
      `with r as (select min(created_at) t from engine.outbox where aggregate_id = $1 and type = 'attempt.recovery_reported'),
            l as (select min(created_at) t from engine.outbox where aggregate_id = $2 and type = 'attempt.leased')
       select r.t is not null reported, l.t is not null leased, coalesce(l.t > r.t, false) after from r, l`, [a1.id, all[1].id])[0];
    expect(order, 're-dispatch (attempt.leased) only after the stop was confirmed (attempt.recovery_reported)')
      .toEqual({ reported: true, leased: true, after: true });

    await page.reload();
    await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'REVIEW_QUEUED');
    await expect(page.getByTestId('attempt-row')).toHaveCount(2);
    await checkpoint(page, info, '02-recovered');
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'F2-006', task_id: task.id, old_attempt: all[0], new_attempt: all[1], final: done.state }, null, 2) });
  } finally {
    try { heal(W); } catch { /* already healed */ }
    clockReset();
    stopFleetRunner(W);
    stopFleetRunner(spare);
  }
});
