// G4-008 核准與 merge 確認 (FR-G4-008, owner W6, profile sandbox, mode ui; ADR-0018 §4).
// Given exact candidate PASS + owner 待核准
// When 核准、合併、遠端確認、post-merge smoke
// Then 未核准不可 merge；tree 一致且 smoke PASS 才 Done
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, pollUntil, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import { command, heldTask, tmpDir } from '../support/s2';
import { bindGitlab, branchSha, ciFinal, expectGitPanel, gitOf, startCrew, stopCrew, type Crew } from '../support/s4';

test('G4-008 | 核准與 merge 確認', {
  annotation: [{ type: 'case_id', description: 'G4-008' }, { type: 'requirement_id', description: 'FR-G4-008' }],
}, async ({ page, request }, info) => {
  test.setTimeout(900_000);
  const seeded = await seedBoard(request, `G4-008-${Date.now()}`);
  bindGitlab(seeded.projectId);
  const op = await engineLogin(request, 'operator');
  let crew: Crew | undefined;
  try {
    const t0 = await heldTask(op, seeded.projectId, 'G4-008 核准後合併');
    crew = startCrew(tmpDir('g4-008'), seeded.projectId);
    expect((await command(op, t0.id, 'ready')).status).toBe(200);
    const t = await pollUntil(() => op.task(t0.id), (x) => x.state === 'MERGE_PENDING', { timeoutMs: 600_000, message: 'MERGE_PENDING' });
    const g = await ciFinal(op, t.id, t.candidate_sha as string);
    expect(g.ci!.status).toBe('success');
    const mainBefore = branchSha('main');
    expect(mainBefore, 'not merged while the owner has not approved').toBe(t.target_sha);
    // the operator cannot approve; only the owner sees the button
    await webLogin(page, 'operator');
    await page.goto(taskPageUrl(seeded.projectId, t.id));
    await expect(page.getByTestId('merge-approve'), 'no merge button for an operator').toHaveCount(0);
    const byOp = await op.post(`/approvals/${t.merge_approval_id}/decision`, { decision: 'approve', digest: 'x', expected_version: 1 });
    expect(byOp.status, 'operator approval refused').toBe(403);
    expect(branchSha('main')).toBe(mainBefore);

    // switch user with no app page open: a background poll racing the cleared cookie would log a 401 (seen in G4-010, f248ad17)
    await page.goto('about:blank');
    await page.context().clearCookies();
    await webLogin(page, 'owner');
    await page.goto(taskPageUrl(seeded.projectId, t.id));
    await expectGitPanel(page, g);
    await checkpoint(page, info, '01-candidate-passed-awaiting-owner');
    await page.getByTestId('merge-approve').click();
    await expect(page.getByRole('status')).toContainText('核准', { timeout: 15_000 });
    const done = await pollUntil(() => op.task(t.id), (x) => x.state === 'DONE' || x.state === 'NEEDS_ATTENTION', { timeoutMs: 180_000, message: 'DONE' });
    expect(done.state).toBe('DONE');
    const m = done.merge_result as { repo: string; merged_sha: string; target_before: string; tree: string; smoke: { status: string } };
    expect(m.repo).toBe('gitlab');
    expect(m.merged_sha, 'merged commit = the validated candidate').toBe(t.candidate_sha);
    expect(m.target_before, 'merged onto the validated target').toBe(t.target_sha);
    expect(m.tree, 'merged tree = validated tree').toBe(t.candidate_tree);
    expect(m.smoke.status, 'post-merge smoke passed').toBe('pass');
    expect(branchSha('main'), 'GitLab main (read from GitLab) is the candidate').toBe(t.candidate_sha);
    await page.reload();
    await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'DONE', { timeout: 15_000 });
    await expect(page.getByTestId('merge-result')).toHaveAttribute('data-repo', 'gitlab');
    await expect(page.getByTestId('merge-result')).toHaveAttribute('data-smoke', 'pass');
    await checkpoint(page, info, '02-merged-read-back-done');
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'G4-008', merge_result: m, git: await gitOf(op, t.id) }, null, 2) });
  } finally {
    stopCrew(crew);
  }
});
