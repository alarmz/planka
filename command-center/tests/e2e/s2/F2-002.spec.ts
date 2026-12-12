// F2-002 能力與 pinned agent (FR-F2-002, owner W2, profile fake, mode ui). TDD RED until S2 lands (ADR-0011 §5).
// Given 不同 tags/專案 ACL，兩個 ready tasks
// When 選指定 agent 並設不可滿足 capability
// Then 符合者領取，不符合者等待且有原因
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, observeFor, pollUntil, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import { attemptsOf, command, heldTask, readyTask, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir } from '../support/s2';

test('F2-002 | 能力與 pinned agent', {
  annotation: [{ type: 'case_id', description: 'F2-002' }, { type: 'requirement_id', description: 'FR-F2-002' }],
}, async ({ page, request }, info) => {
  test.setTimeout(300_000);
  const label = `F2-002-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const other = await seedBoard(request, `${label}-other`);
  const op = await engineLogin(request, 'operator');
  const dir = tmpDir('f2-002');
  // Tags and project ACLs differ: A {dev} on this project, B {dev, review} on this project,
  // C {dev, gpu} only on ANOTHER project (has the tag but not the ACL).
  const A = registerFleetAgent(dir, 'claude-ai01', [seeded.projectId], ['dev']);
  const B = registerFleetAgent(dir, 'codex-ai01', [seeded.projectId], ['dev', 'review']);
  const C = registerFleetAgent(dir, 'claude-ai02', [other.projectId], ['dev', 'gpu']);

  const pinned = await heldTask(op, seeded.projectId, `${label} 指定 B`);
  await webLogin(page, 'operator');
  await page.goto(taskPageUrl(seeded.projectId, pinned.id));
  await page.getByTestId('task-assign-select').selectOption(B.agentId);
  await page.getByTestId('task-assign').click();
  await pollUntil(() => op.task(pinned.id), (t) => t.pinned_agent === B.agentId,
    { timeoutMs: 15_000, message: 'UI assign stored pinned_agent = B' });
  const rel = await command(op, pinned.id, 'ready');
  expect(rel.status, 'release pinned task').toBe(200);
  const gpu = await readyTask(op, seeded.projectId, `${label} 需要 gpu`, { capability: 'gpu' });
  await checkpoint(page, info, '01-assigned');

  try {
    for (const a of [A, B, C]) startFleetRunner(a, 'success');
    // The pinned task is claimed by B, never by A (also idle, also eligible by capability and ACL).
    const done = await pollUntil(() => op.task(pinned.id), (t) => t.state === 'REVIEW_QUEUED',
      { timeoutMs: 90_000, message: 'pinned task completed' });
    const att = attemptsOf(pinned.id);
    expect(att.map((x) => x.agent_id), 'pinned task ran only on B').toEqual([B.agentId]);
    expect(done.state).toBe('REVIEW_QUEUED');

    // The gpu task waits: A/B lack the tag, C has it but no ACL on this project. Reason is explicit.
    const waiting = await observeFor(() => op.task(gpu.id), (t) => t.state === 'READY',
      { durationMs: 15_000, intervalMs: 2_000, message: 'unsatisfiable task stays READY (not dispatched)' });
    expect(attemptsOf(gpu.id), 'no attempt ever created for the unsatisfiable task').toHaveLength(0);
    expect(waiting.wait_reason, 'wait_reason names the unmet capability').toBe('capability_unavailable');
    await page.goto(taskPageUrl(seeded.projectId, gpu.id));
    await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'READY');
    await expect(page.getByTestId('wait-reason'), 'UI shows why it waits').toHaveAttribute('data-reason', 'capability_unavailable');
    await expect(page.getByTestId('wait-reason')).not.toBeEmpty();
    await checkpoint(page, info, '02-gpu-waiting-with-reason');

    // A task pinned to an agent that may not work on this project waits too, with its own reason; A and B stay away.
    const pinnedC = await readyTask(op, seeded.projectId, `${label} 指定 C`, { pinned_agent: C.agentId });
    const waitC = await observeFor(() => op.task(pinnedC.id), (t) => t.state === 'READY',
      { durationMs: 10_000, intervalMs: 2_000, message: 'task pinned to an agent without ACL stays READY' });
    expect(attemptsOf(pinnedC.id), 'no other agent took the pinned task').toHaveLength(0);
    expect(waitC.wait_reason).toBe('pinned_agent_unavailable');

    await page.goto(taskPageUrl(seeded.projectId, pinned.id));
    await expect(page.getByTestId('attempt-row')).toHaveCount(1);
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'F2-002', pinned_task: pinned.id, pinned_agent: B.agentId, gpu_task: gpu.id, wait_reason: waiting.wait_reason }, null, 2) });
  } finally {
    for (const a of [A, B, C]) stopFleetRunner(a);
  }
});
