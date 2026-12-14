// G4-004 CI fail-fix-pass (FR-G4-004, owner W6, profile sandbox, mode ui; ADR-0018 §4).
// Given sandbox pipeline 可控制失敗
// When push failing test，修正再跑
// Then 失敗禁止 merge；修正後同 SHA gates 全通過方可待核准
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, pollUntil, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import { command, heldTask, tmpDir } from '../support/s2';
import { approveViaApi, bindGitlab, branchSha, ciFinal, expectGitPanel, gitOf, startCrew, stopCrew, type Crew } from '../support/s4';

test('G4-004 | CI fail-fix-pass', {
  annotation: [{ type: 'case_id', description: 'G4-004' }, { type: 'requirement_id', description: 'FR-G4-004' }],
}, async ({ page, request }, info) => {
  test.setTimeout(1_200_000);
  const seeded = await seedBoard(request, `G4-004-${Date.now()}`);
  bindGitlab(seeded.projectId);
  const op = await engineLogin(request, 'operator');
  let crew: Crew | undefined;
  try {
    const t0 = await heldTask(op, seeded.projectId, 'G4-004 CI 失敗後修正', { retry_budget: 3 });
    crew = startCrew(tmpDir('g4-004'), seeded.projectId, { dev: 'ci_break_once' });   // first commit breaks a test in CI
    expect((await command(op, t0.id, 'ready')).status).toBe(200);
    const failed = await pollUntil(() => gitOf(op, t0.id), (g) => g.ci?.status === 'failed', { timeoutMs: 600_000, message: 'first pipeline failed' });
    const bad = failed.ci!.candidate_sha;
    expect(bad, 'the failed pipeline ran on the exact candidate').toBe(failed.candidate_sha);
    await webLogin(page, 'operator');
    await page.goto(taskPageUrl(seeded.projectId, t0.id));
    await expect(page.getByTestId('git-ci')).toHaveAttribute('data-status', 'failed', { timeout: 15_000 });
    await expect(page.getByTestId('git-merge-blocked'), 'UI: merge blocked while CI failed').toBeVisible();
    await checkpoint(page, info, '01-ci-failed-merge-blocked');
    const mainBefore = branchSha('main');

    // the failed candidate never reaches MERGE_PENDING (validation sends it back as ci_failure; or MERGE_PENDING is superseded)
    let t = await pollUntil(() => op.task(t0.id), (x) => (x.state === 'MERGE_PENDING' && x.candidate_sha !== bad) || x.state === 'NEEDS_ATTENTION',
      { timeoutMs: 900_000, message: 'fixed candidate MERGE_PENDING' });
    if (t.state === 'NEEDS_ATTENTION') {
      expect((await command(op, t.id, 'retry')).status).toBe(200);
      t = await pollUntil(() => op.task(t0.id), (x) => x.state === 'MERGE_PENDING' && x.candidate_sha !== bad, { timeoutMs: 900_000, message: 'MERGE_PENDING after retry' });
    }
    expect(branchSha('main'), 'nothing merged from the failing candidate').toBe(mainBefore);
    const g = await ciFinal(op, t.id, t.candidate_sha as string);
    expect(g.ci!.status, 'pipeline of the fixed candidate (same SHA) passed').toBe('success');
    expect(g.ci!.candidate_sha).toBe(t.candidate_sha);
    expect((await op.attempts(t.id)).filter((a) => a.stage_kind === 'dev').length, 'a fix attempt was made').toBeGreaterThanOrEqual(2);
    const owner = await engineLogin(await (await import('@playwright/test')).request.newContext(), 'owner');
    const appr = await owner.ok<{ decision: string; payload?: { candidate_sha?: string } }>(`/approvals/${t.merge_approval_id}`);
    expect(appr.decision, 'only now awaiting the owner').toBe('pending');
    await page.reload();
    await expectGitPanel(page, g);
    await expect(page.getByTestId('git-merge-blocked')).toHaveCount(0);
    await checkpoint(page, info, '02-fixed-candidate-ci-green-awaiting-owner');
    const r = await approveViaApi(owner, t.merge_approval_id as string);
    expect(r.status, `approve ${r.status}`).toBe(202);
    const done = await pollUntil(() => op.task(t.id), (x) => x.state === 'DONE' || x.state === 'NEEDS_ATTENTION', { timeoutMs: 180_000, message: 'DONE' });
    expect(done.state).toBe('DONE');
    expect(branchSha('main')).toBe(t.candidate_sha);
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'G4-004', failed_candidate: bad, failed_pipeline: failed.ci, fixed_candidate: t.candidate_sha, fixed_pipeline: g.ci }, null, 2) });
  } finally {
    stopCrew(crew);
  }
});
