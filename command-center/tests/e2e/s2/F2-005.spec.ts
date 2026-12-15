// F2-005 取消與子程序 (FR-F2-005, owner W3, profile fake, mode ui). TDD RED until S2 lands (ADR-0011 §6).
// Given fixture 建立 child/grandchild
// When UI cancel，等待 ACK，查 cgroup/process
// Then 先 requested 再 canceled，所有子程序停止，證據保留
// ADR-0013 §2: the same holds in every execution stage — a running review is stopped the same way (requested → tree clear →
// canceled); queued stages and MERGE_PENDING (nothing running) cancel at once, nothing is merged, evidence and refs are kept.
// cgroup check needs per-account systemd units (D-03, ADR-0011 Q-S2-03); this case checks the process tree via /proc.
import path from 'node:path';
import { test, expect, checkpoint } from '../support/fixtures';
import { dbq, engineLogin, pollUntil, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import {
  activeLeasesByAgent, attemptsOf, command, pgMembers, pidAlive, readTrace, readyTask, registerFleetAgent, runnerStatus,
  startFleetRunner, stopFleetRunner, tmpDir, type FleetAgent,
} from '../support/s2';
import { gitInspect, mainSha, repoBind } from '../support/s3';

const stagesOf = (taskId: string) => dbq<{ stage_kind: string; state: string }>(
  'select stage_kind, state from engine.attempts where task_id = $1 order by seq', [taskId]);

test('F2-005 | 取消與子程序', {
  annotation: [{ type: 'case_id', description: 'F2-005' }, { type: 'requirement_id', description: 'FR-F2-005' }],
}, async ({ page, request }, info) => {
  test.setTimeout(600_000);
  const label = `F2-005-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  repoBind(seeded.projectId); // review/validation need a candidate (ADR-0013 §1)
  const op = await engineLogin(request, 'operator');
  const dir = tmpDir('f2-005');
  const trace = path.join(dir, 'trace.jsonl');
  const W = registerFleetAgent(dir, 'claude-alarmchang', [seeded.projectId]);
  const task = await readyTask(op, seeded.projectId, `${label} 取消`);
  const more: FleetAgent[] = [];

  try {
    startFleetRunner(W, 'child_procs', { trace, graceS: 3 });
    await pollUntil(() => op.task(task.id), (t) => t.state === 'RUNNING', { timeoutMs: 60_000, message: 'task RUNNING' });
    const rec = await pollUntil(async () => readTrace(trace), (r) => r.length === 1 && r[0].children.length === 2,
      { timeoutMs: 30_000, message: 'fixture reported its child and grandchild-spawning helper' });
    const { pid, pgid } = rec[0];
    const group = await pollUntil(async () => pgMembers(pgid), (m) => m.length >= 4,
      { timeoutMs: 10_000, message: 'provider + child + sh + grandchild alive in the provider process group' });
    expect(runnerStatus(W).provider_pids, 'runner-ctl status reports the provider pid').toContain(pid);
    const eventsBefore = dbq<{ n: number }>('select count(*)::int n from engine.attempt_events where attempt_id = $1',
      [attemptsOf(task.id)[0].id])[0].n;

    // UI cancel: first CANCEL_REQUESTED ("requested", not pretending it stopped)...
    await webLogin(page, 'operator');
    await page.goto(taskPageUrl(seeded.projectId, task.id));
    await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'RUNNING');
    const resp = page.waitForResponse((r) => r.url().includes(`/tasks/${task.id}/commands`) && r.request().method() === 'POST');
    await page.getByTestId('task-cancel').click();
    const body = await (await resp).json();
    expect(body.status, 'cancel answered as requested, not confirmed').toBe('requested');
    expect(body.state).toBe('CANCEL_REQUESTED');
    await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', /CANCEL_REQUESTED|CANCELED/);
    await checkpoint(page, info, '01-cancel-requested');

    // ...then CANCELED only after the runner confirmed the whole tree is gone.
    await pollUntil(() => op.task(task.id), (t) => t.state === 'CANCELED', { timeoutMs: 60_000, message: 'task CANCELED after runner ACK' });
    const trans = dbq<{ to: string }>(
      "select payload->>'to' as to from engine.outbox where aggregate_id = $1 and type = 'task.transitioned' order by created_at, event_id", [task.id]);
    const order = trans.map((x) => x.to);
    expect(order.indexOf('CANCEL_REQUESTED'), `CANCEL_REQUESTED before CANCELED: ${order}`).toBeGreaterThan(-1);
    expect(order.indexOf('CANCEL_REQUESTED')).toBeLessThan(order.indexOf('CANCELED'));
    for (const p of [pid, ...group]) expect(pidAlive(p), `process ${p} of the provider tree stopped`).toBe(false);
    expect(pgMembers(pgid), 'no process left in the provider process group').toEqual([]);

    const att = attemptsOf(task.id);
    expect(att.map((a) => [a.state, a.failure_class]), 'attempt canceled, kept').toEqual([['canceled', 'canceled']]);
    expect(activeLeasesByAgent([W.agentId]).size, 'lease released').toBe(0);
    const fin = dbq<{ kind: string; data: Record<string, unknown> }>(
      'select kind, data from engine.attempt_events where attempt_id = $1 order by seq desc limit 1', [att[0].id])[0];
    expect(fin.kind).toBe('finished');
    expect(fin.data.tree_clear, 'runner confirmed the process tree is clear').toBe(true);
    const eventsAfter = dbq<{ n: number }>('select count(*)::int n from engine.attempt_events where attempt_id = $1', [att[0].id])[0].n;
    expect(eventsAfter, 'evidence kept: events before cancel still there').toBeGreaterThan(eventsBefore);
    expect(runnerStatus(W).runner, 'runner itself survives a cancel').toBe('up');

    await page.reload();
    await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'CANCELED');
    await expect(page.getByTestId('attempt-row')).toHaveAttribute('data-state', 'canceled');
    await checkpoint(page, info, '02-canceled-tree-clear');
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'F2-005', task_id: task.id, attempt_id: att[0].id, provider_pid: pid, pgid, group, transitions: order }, null, 2) });
    stopFleetRunner(W);

    // ---- Review stage (ADR-0013 §2): a running REVIEW is canceled in the UI the same way, its whole tree stopped.
    const D = registerFleetAgent(dir, 'claude-ai01', [seeded.projectId], ['dev']);
    const R = registerFleetAgent(dir, 'codex-ai01', [seeded.projectId], ['review']);
    more.push(D, R);
    const rtrace = path.join(dir, 'review-trace.jsonl');
    startFleetRunner(D, 'success');
    startFleetRunner(R, 'child_procs', { trace: rtrace, graceS: 3 });
    const t2 = await readyTask(op, seeded.projectId, `${label} 審查中取消`);
    await pollUntil(() => op.task(t2.id), (t) => t.state === 'REVIEWING', { timeoutMs: 90_000, message: 'task 2 REVIEWING' });
    const rrec = await pollUntil(async () => readTrace(rtrace), (r) => r.length === 1 && r[0].children.length === 2,
      { timeoutMs: 30_000, message: 'review provider spawned its child and grandchild-spawning helper' });
    const rgroup = await pollUntil(async () => pgMembers(rrec[0].pgid), (m) => m.length >= 4,
      { timeoutMs: 10_000, message: 'review provider tree alive' });
    await page.goto(taskPageUrl(seeded.projectId, t2.id));
    await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'REVIEWING');
    const resp2 = page.waitForResponse((r) => r.url().includes(`/tasks/${t2.id}/commands`) && r.request().method() === 'POST');
    await page.getByTestId('task-cancel').click();
    const body2 = await (await resp2).json();
    expect([body2.status, body2.state], 'review cancel is requested first, not pretended').toEqual(['requested', 'CANCEL_REQUESTED']);
    await pollUntil(() => op.task(t2.id), (t) => t.state === 'CANCELED', { timeoutMs: 60_000, message: 'task 2 CANCELED after the reviewer confirmed' });
    for (const p of [rrec[0].pid, ...rgroup]) expect(pidAlive(p), `review process ${p} stopped`).toBe(false);
    expect(pgMembers(rrec[0].pgid), 'nothing left of the review provider group').toEqual([]);
    expect(stagesOf(t2.id).map((a) => [a.stage_kind, a.state]), 'dev evidence kept, review canceled').toEqual([['dev', 'succeeded'], ['review', 'canceled']]);
    const order2 = dbq<{ to: string }>("select payload->>'to' as to from engine.outbox where aggregate_id = $1 and type = 'task.transitioned' order by created_at, event_id", [t2.id]).map((x) => x.to);
    expect(order2.slice(-3), `REVIEWING → CANCEL_REQUESTED → CANCELED: ${order2}`).toEqual(['REVIEWING', 'CANCEL_REQUESTED', 'CANCELED']);
    expect(activeLeasesByAgent([R.agentId]).size, 'review lease released').toBe(0);
    expect(gitInspect(seeded.projectId, 'for-each-ref', '--format=%(refname)', `refs/cc/candidates/${t2.id}`), 'candidate ref kept').toBe(`refs/cc/candidates/${t2.id}`);
    await page.reload();
    await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'CANCELED');
    await checkpoint(page, info, '03-review-canceled-tree-clear');
    stopFleetRunner(R);

    // ---- Queued stage: REVIEW_QUEUED has nothing running, so cancel is confirmed at once.
    const t3 = await readyTask(op, seeded.projectId, `${label} 排隊中取消`);
    const q = await pollUntil(() => op.task(t3.id), (t) => t.state === 'REVIEW_QUEUED', { timeoutMs: 90_000, message: 'task 3 REVIEW_QUEUED' });
    expect(q.state).toBe('REVIEW_QUEUED');
    const c3 = await command(op, t3.id, 'cancel');
    expect([c3.status, c3.body.status, c3.body.state], `queued cancel ${JSON.stringify(c3.body)}`).toEqual([200, 'confirmed', 'CANCELED']);
    expect(stagesOf(t3.id).map((a) => [a.stage_kind, a.state]), 'dev attempt kept').toEqual([['dev', 'succeeded']]);

    // ---- MERGE_PENDING: canceled before the owner decides → nothing merged, the merge approval is canceled.
    const R2 = registerFleetAgent(dir, 'codex-ai02', [seeded.projectId], ['review']);
    const V = registerFleetAgent(dir, 'claude-ai02', [seeded.projectId], ['validation']);
    more.push(R2, V);
    startFleetRunner(R2, 'review_accept');
    startFleetRunner(V, 'validate_pass');
    const t4 = await readyTask(op, seeded.projectId, `${label} 待合併取消`);
    const mp = await pollUntil(() => op.task(t4.id), (t) => t.state === 'MERGE_PENDING', { timeoutMs: 150_000, message: 'task 4 MERGE_PENDING' });
    const before = mainSha(seeded.projectId);
    await page.goto(taskPageUrl(seeded.projectId, t4.id));
    await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'MERGE_PENDING');
    const resp4 = page.waitForResponse((r) => r.url().includes(`/tasks/${t4.id}/commands`) && r.request().method() === 'POST');
    await page.getByTestId('task-cancel').click();
    const body4 = await (await resp4).json();
    expect([body4.status, body4.state], 'MERGE_PENDING cancel').toEqual(['confirmed', 'CANCELED']);
    await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'CANCELED');
    const appr = dbq<{ decision: string }>('select decision from engine.approvals where id = $1', [String(mp.merge_approval_id)]);
    expect(appr[0]?.decision, 'pending merge approval canceled').toBe('canceled');
    expect(mainSha(seeded.projectId), 'nothing merged by a canceled task').toBe(before);
    expect(stagesOf(t4.id).map((a) => a.stage_kind), 'dev/review/validation evidence kept').toEqual(['dev', 'review', 'validation']);
    await checkpoint(page, info, '04-merge-pending-canceled');
    await info.attach('assertion-summary-stages.json', { contentType: 'application/json', body: JSON.stringify({
      review_cancel: { task_id: t2.id, transitions: order2, pid: rrec[0].pid, group: rgroup }, queued_cancel: t3.id,
      merge_pending_cancel: { task_id: t4.id, main_before: before } }, null, 2) });
  } finally {
    stopFleetRunner(W);
    for (const a of more) stopFleetRunner(a);
  }
});
