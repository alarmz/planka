// G4-002 跨 agent review (FR-G4-002, owner W6, profile sandbox, mode ui; ADR-0018 §5).
// Given dev commit，另一 reviewer 可用
// When 提交 review，嘗試自審，再由不同身份審查
// Then 自審拒絕；獨立 review 綁 exact candidate
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, observeFor, pollUntil, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import { command, heldTask, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir, type FleetAgent } from '../support/s2';
import { bindGitlab, gitOf, mrNotes } from '../support/s4';

test('G4-002 | 跨 agent review', {
  annotation: [{ type: 'case_id', description: 'G4-002' }, { type: 'requirement_id', description: 'FR-G4-002' }],
}, async ({ page, request }, info) => {
  test.setTimeout(900_000);
  const seeded = await seedBoard(request, `G4-002-${Date.now()}`);
  bindGitlab(seeded.projectId);
  const op = await engineLogin(request, 'operator');
  const dir = tmpDir('g4-002');
  const dev = registerFleetAgent(dir, 'claude-ai01', [seeded.projectId], ['dev', 'review']);   // the author can review — not its own task
  const sameProvider = registerFleetAgent(dir, 'claude-ai02', [seeded.projectId], ['review']);
  const codex = registerFleetAgent(dir, 'codex-ai01', [seeded.projectId], ['review']);
  const started: FleetAgent[] = [];
  try {
    const t0 = await heldTask(op, seeded.projectId, 'G4-002 跨 provider 審查');
    startFleetRunner(dev, 'success'); started.push(dev);
    startFleetRunner(sameProvider, 'review_accept'); started.push(sameProvider);
    expect((await command(op, t0.id, 'ready')).status).toBe(200);
    const queued = await pollUntil(() => op.task(t0.id), (x) => x.state === 'REVIEW_QUEUED', { timeoutMs: 300_000, message: 'REVIEW_QUEUED' });
    // self-review and same-provider review are refused: two idle Claude reviewers never take it
    await observeFor(() => op.task(t0.id), (x) => x.state === 'REVIEW_QUEUED', { durationMs: 25_000, message: 'stays REVIEW_QUEUED without a cross-provider reviewer' });
    expect((await op.attempts(t0.id)).map((a) => a.stage_kind), 'no review attempt by the author or another Claude').toEqual(['dev']);
    await webLogin(page, 'operator');
    await page.goto(taskPageUrl(seeded.projectId, t0.id));
    await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'REVIEW_QUEUED');
    await checkpoint(page, info, '01-no-self-or-same-provider-review');

    startFleetRunner(codex, 'review_accept'); started.push(codex);
    await pollUntil(() => op.task(t0.id), (x) => ['VALIDATION_QUEUED', 'VALIDATING'].includes(x.state), { timeoutMs: 180_000, message: 'reviewed' });
    const review = (await op.attempts(t0.id)).filter((a) => a.stage_kind === 'review');
    expect(review.map((a) => [a.agent_id, a.state]), 'one review, by the Codex identity').toEqual([[codex.agentId, 'succeeded']]);
    const g = await pollUntil(() => gitOf(op, t0.id), (x) => x.ops.some((o) => o.kind === 'note' && o.state === 'done'),
      { timeoutMs: 120_000, message: 'review posted on the MR' });
    const notes = mrNotes(g.mr_iid!);
    expect(notes, 'one review note on the MR').toHaveLength(1);
    expect(notes[0].body, 'bound to the exact candidate').toContain(String(queued.candidate_sha));
    expect(notes[0].body).toContain(codex.agentId);
    expect(notes[0].body).toContain('(codex)');
    await page.reload();
    await expect(page.locator('[data-testid=git-op][data-kind=note]')).toHaveAttribute('data-state', 'done', { timeout: 15_000 });
    await checkpoint(page, info, '02-independent-review-on-the-mr');
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'G4-002', candidate_sha: queued.candidate_sha, review_agent: codex.agentId, mr_iid: g.mr_iid, note: notes[0].body }, null, 2) });
  } finally {
    for (const a of started) stopFleetRunner(a);
  }
});
