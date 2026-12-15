// G4-006 target race (FR-G4-006, owner W6, profile sandbox, mode ui; ADR-0018 §4).
// Given candidate 已綠，target 分支可變更
// When 合併前推入另一合法變更
// Then 舊 candidate 不可合併；新 candidate 重審重驗
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, pollUntil, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import { command, heldTask, tmpDir } from '../support/s2';
import { approveViaApi, bindGitlab, branchSha, ciFinal, gitOf, startCrew, stopCrew, type Crew } from '../support/s4';

test('G4-006 | target race', {
  annotation: [{ type: 'case_id', description: 'G4-006' }, { type: 'requirement_id', description: 'FR-G4-006' }],
}, async ({ page, request }, info) => {
  test.setTimeout(1_500_000);
  const seeded = await seedBoard(request, `G4-006-${Date.now()}`);
  bindGitlab(seeded.projectId);
  const op = await engineLogin(request, 'operator');
  const owner = await engineLogin(await (await import('@playwright/test')).request.newContext(), 'owner');
  let crew: Crew | undefined;
  try {
    const a = await heldTask(op, seeded.projectId, 'G4-006 先合併的合法變更');
    const b = await heldTask(op, seeded.projectId, 'G4-006 已綠的 candidate');
    crew = startCrew(tmpDir('g4-006'), seeded.projectId);
    expect((await command(op, a.id, 'ready')).status).toBe(200);
    expect((await command(op, b.id, 'ready')).status).toBe(200);
    for (const id of [a.id, b.id]) {
      const t = await pollUntil(() => op.task(id), (x) => x.state === 'MERGE_PENDING', { timeoutMs: 600_000, message: `${id} MERGE_PENDING` });
      expect((await ciFinal(op, id, t.candidate_sha as string)).ci!.status).toBe('success');
    }
    const ta = await op.task(a.id);
    const tb = await op.task(b.id);
    expect(tb.target_sha, 'both green candidates target the same main').toBe(ta.target_sha);
    const gb1 = await gitOf(op, b.id);
    await webLogin(page, 'owner');
    await page.goto(taskPageUrl(seeded.projectId, b.id));
    await expect(page.getByTestId('git-ci')).toHaveAttribute('data-status', 'success', { timeout: 15_000 });
    await checkpoint(page, info, '01-b-green-before-the-race');

    expect((await approveViaApi(owner, ta.merge_approval_id as string)).status).toBe(202);   // another legal change lands on main
    expect((await pollUntil(() => op.task(a.id), (x) => ['DONE', 'NEEDS_ATTENTION'].includes(x.state), { timeoutMs: 180_000, message: 'A DONE' })).state).toBe('DONE');
    expect(branchSha('main'), 'main moved').toBe(ta.candidate_sha);

    const old = tb.candidate_sha as string;
    await page.reload();
    await page.getByTestId('merge-approve').click();   // the owner approves the OLD candidate: the broker must refuse to merge it
    const nb = await pollUntil(() => op.task(b.id), (x) => x.candidate_sha !== old, { timeoutMs: 180_000, message: 'B retargeted' });
    expect(branchSha('main'), 'the old candidate was never merged').toBe(ta.candidate_sha);
    const gb2 = await gitOf(op, b.id);
    expect(gb2.candidate_ref, 'a new candidate branch').not.toBe(gb1.candidate_ref);
    expect(branchSha(gb1.candidate_ref!), 'old candidate branch kept as history').toBe(old);
    const nb2 = await pollUntil(() => op.task(b.id), (x) => x.state === 'MERGE_PENDING' && x.candidate_sha !== old,
      { timeoutMs: 900_000, message: 'B re-reviewed and re-validated' });
    expect(nb2.target_sha, 'new candidate targets the new main').toBe(ta.candidate_sha);
    const stages = (await op.attempts(b.id)).map((x) => x.stage_kind);
    expect(stages.filter((s) => s === 'review').length, 're-reviewed').toBeGreaterThanOrEqual(2);
    expect(stages.filter((s) => s === 'validation').length, 're-validated').toBeGreaterThanOrEqual(2);
    const g = await ciFinal(op, b.id, nb2.candidate_sha as string);
    expect(g.ci!.status, 'CI ran on the NEW candidate').toBe('success');
    await page.reload();
    await expect(page.getByTestId('git-candidate-ref')).toHaveText(g.candidate_ref!, { timeout: 15_000 });
    await checkpoint(page, info, '02-new-candidate-rereviewed-revalidated');
    expect((await approveViaApi(owner, nb2.merge_approval_id as string)).status).toBe(202);
    const done = await pollUntil(() => op.task(b.id), (x) => ['DONE', 'NEEDS_ATTENTION'].includes(x.state), { timeoutMs: 180_000, message: 'B DONE' });
    expect(done.state).toBe('DONE');
    expect((done.merge_result as { merged_sha: string }).merged_sha).toBe(nb2.candidate_sha);
    expect(branchSha('main')).toBe(nb2.candidate_sha);
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'G4-006', a_merged: ta.candidate_sha, b_old: old, b_new: nb2.candidate_sha, refs: [gb1.candidate_ref, g.candidate_ref], nb: nb.state }, null, 2) });
  } finally {
    stopCrew(crew);
  }
});
