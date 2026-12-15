// F2-011 控制面與 DB 重啟 (FR-F2-011, owner W2, profile fake, mode ui). TDD RED until S2 lands (ADR-0011 §9).
// Given 存在 running/queued/outbox
// When kill scheduler、重啟 DB 及 Engine
// Then 歷史保留、reconcile 安全恢復，無重派/孤兒
// The scheduler, lease sweeper and Planka drain run inside the Engine container: `engine-ctl.sh kill` SIGKILLs all of them.
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, checkpoint } from '../support/fixtures';
import { dbq, engineLogin, PlankaS1, pollUntil, projectedList, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import {
  activeAttemptsByTask, attemptsOf, engineCtlS2, heldTask, pgMembers, pidAlive, readTrace, readyTask, registerFleetAgent,
  startFleetRunner, stopFleetRunner, tmpDir,
} from '../support/s2';

test('F2-011 | 控制面與 DB 重啟', {
  annotation: [{ type: 'case_id', description: 'F2-011' }, { type: 'requirement_id', description: 'FR-F2-011' }],
}, async ({ page, request }, info) => {
  test.setTimeout(480_000);
  const label = `F2-011-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  let op = await engineLogin(request, 'operator');
  const pk = await PlankaS1.login(request);
  const dir = tmpDir('f2-011');
  const barrier = path.join(dir, 'release');
  const trace = path.join(dir, 'trace.jsonl');
  const R = registerFleetAgent(dir, 'claude-ai02', [seeded.projectId]);
  const running = await readyTask(op, seeded.projectId, `${label} 執行中`);
  let paused = false;

  try {
    startFleetRunner(R, 'barrier', { barrier, trace });
    await pollUntil(() => op.task(running.id), (t) => t.state === 'RUNNING', { timeoutMs: 60_000, message: 'task RUNNING' });
    const queued = await readyTask(op, seeded.projectId, `${label} 排隊中`); // R is busy → stays READY
    // Unpublished outbox: Planka paused while a new managed task is created/approved (its projection cannot be written).
    engineCtlS2('planka-pause');
    paused = true;
    const pending = await heldTask(op, seeded.projectId, `${label} 待投影`);
    const before = {
      attempt: attemptsOf(running.id),
      events: dbq<{ n: number }>('select count(*)::int n from engine.attempt_events where attempt_id = $1', [attemptsOf(running.id)[0].id])[0].n,
      outbox: dbq<{ event_id: string }>('select event_id::text from engine.outbox where project_id = $1', [seeded.projectId]).map((r) => r.event_id),
      unpublished: dbq<{ event_id: string }>('select event_id::text from engine.outbox where project_id = $1 and published_at is null',
        [seeded.projectId]).map((r) => r.event_id),
      approvals: dbq<{ n: number }>('select count(*)::int n from engine.approvals where project_id = $1', [seeded.projectId])[0].n,
    };
    expect(before.unpublished.length, 'outbox rows waiting to be published').toBeGreaterThan(0);
    expect(before.attempt.map((a) => a.state)).toEqual(['running']);
    expect((await op.task(queued.id)).state, 'second task queued').toBe('READY');

    // Kill the whole control plane (no graceful shutdown), restart the DB, start the Engine again, resume Planka.
    engineCtlS2('kill');
    engineCtlS2('db-restart');
    engineCtlS2('start');
    engineCtlS2('planka-unpause');
    paused = false;
    op = await engineLogin(request, 'operator'); // sessions survive in the DB, but use a fresh one to be independent of that

    // History kept.
    const outboxAfter = dbq<{ event_id: string }>('select event_id::text from engine.outbox where project_id = $1', [seeded.projectId]).map((r) => r.event_id);
    expect(before.outbox.every((id) => outboxAfter.includes(id)), 'every pre-crash outbox event still there').toBe(true);
    expect(dbq<{ n: number }>('select count(*)::int n from engine.attempt_events where attempt_id = $1', [before.attempt[0].id])[0].n,
      'attempt events kept').toBeGreaterThanOrEqual(before.events);
    expect(dbq<{ n: number }>('select count(*)::int n from engine.approvals where project_id = $1', [seeded.projectId])[0].n).toBe(before.approvals);

    // Reconcile: pending outbox drained, the pending projection created exactly once.
    await pollUntil(async () => dbq<{ n: number }>('select count(*)::int n from engine.outbox where event_id = any($1::uuid[]) and published_at is null',
      [before.unpublished])[0].n, (n) => n === 0, { timeoutMs: 90_000, message: 'pre-crash outbox published after restart' });
    const proj = await pollUntil(() => op.task(pending.id), (t) => !!t.planka_card_id, { timeoutMs: 60_000, message: 'pending task projected' });
    const marked = (await pk.boardCards(seeded.boardId)).filter((c) => c.id === proj.planka_card_id || c.name === proj.title);
    expect(marked, 'exactly one card for the pending task (no duplicate projection)').toHaveLength(1);
    expect(marked[0].listId).toBe(seeded.lists[projectedList(proj.state)]);

    // No re-dispatch: the running attempt is the same one (same id, same epoch) and still running.
    const same = attemptsOf(running.id);
    expect(same.map((a) => [a.id, a.lease_epoch, a.state]), 'running attempt survived unchanged')
      .toEqual([[before.attempt[0].id, before.attempt[0].lease_epoch, 'running']]);
    await webLogin(page, 'operator');
    await page.goto(taskPageUrl(seeded.projectId, running.id));
    await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'RUNNING');
    await expect(page.getByTestId('sync-status')).toHaveAttribute('data-state', 'live', { timeout: 60_000 });
    await checkpoint(page, info, '01-after-restart-running');

    fs.writeFileSync(barrier, 'open');
    await pollUntil(async () => Promise.all([op.task(running.id), op.task(queued.id)]), ([a, b]) => a.state === 'REVIEW_QUEUED' && b.state === 'REVIEW_QUEUED',
      { timeoutMs: 120_000, message: 'running task finished, queued task dispatched once and finished' });
    expect(attemptsOf(running.id)).toHaveLength(1);
    expect(attemptsOf(queued.id), 'queued task ran exactly once').toHaveLength(1);
    expect(activeAttemptsByTask([running.id, queued.id]).size, 'no active attempt left').toBe(0);
    const orphans = dbq<{ n: number }>(
      `select count(*)::int n from engine.leases l join engine.attempts a on a.id = l.attempt_id
       where l.released_at is null and a.state not in ('leased','running')`)[0].n;
    expect(orphans, 'no orphan lease (active lease on a finished attempt)').toBe(0);
    for (const r of readTrace(trace)) {
      expect(pidAlive(r.pid), `provider ${r.pid} exited`).toBe(false);
      expect(pgMembers(r.pgid), `nothing left in provider group ${r.pgid}`).toEqual([]);
    }
    await page.reload();
    await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'REVIEW_QUEUED');
    await checkpoint(page, info, '02-recovered-no-redispatch');
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'F2-011', running_task: running.id, queued_task: queued.id, pending_task: pending.id,
      unpublished_before: before.unpublished.length, attempt: before.attempt[0] }, null, 2) });
  } finally {
    if (paused) { try { engineCtlS2('planka-unpause'); } catch { /* reported by the failing assertion */ } }
    stopFleetRunner(R);
  }
});
