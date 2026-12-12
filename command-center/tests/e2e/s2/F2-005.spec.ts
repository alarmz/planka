// F2-005 取消與子程序 (FR-F2-005, owner W3, profile fake, mode ui). TDD RED until S2 lands (ADR-0011 §6).
// Given fixture 建立 child/grandchild
// When UI cancel，等待 ACK，查 cgroup/process
// Then 先 requested 再 canceled，所有子程序停止，證據保留
// cgroup check needs per-account systemd units (D-03, ADR-0011 Q-S2-03); this case checks the process tree via /proc.
import path from 'node:path';
import { test, expect, checkpoint } from '../support/fixtures';
import { dbq, engineLogin, pollUntil, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import {
  activeLeasesByAgent, attemptsOf, pgMembers, pidAlive, readTrace, readyTask, registerFleetAgent, runnerStatus,
  startFleetRunner, stopFleetRunner, tmpDir,
} from '../support/s2';

test('F2-005 | 取消與子程序', {
  annotation: [{ type: 'case_id', description: 'F2-005' }, { type: 'requirement_id', description: 'FR-F2-005' }],
}, async ({ page, request }, info) => {
  test.setTimeout(300_000);
  const label = `F2-005-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const dir = tmpDir('f2-005');
  const trace = path.join(dir, 'trace.jsonl');
  const W = registerFleetAgent(dir, 'claude-alarmchang', [seeded.projectId]);
  const task = await readyTask(op, seeded.projectId, `${label} 取消`);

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
  } finally {
    stopFleetRunner(W);
  }
});
