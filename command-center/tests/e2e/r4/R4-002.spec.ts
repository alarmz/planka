// R4-002 專案綁定 GitLab project，兩個 GitLab project 同時跑到 DONE (ADR-0019 §3 R4-002/R4-003; extension case: dev regression).
// Given repo 管理員已把 cc-sandbox/app2 加入並測試連線通過
// When Owner 在專案的 Repository 頁把 A 綁到 app2；B 綁 app；兩個任務同時跑到 MERGE_PENDING 並核准
// Then A 的 MR／candidate／merge 只在 app2，B 只在 app；開工後 Repository 鎖住
import { test, expect, checkpoint } from '../support/fixtures';
import { engineAdmin, engineLogin, engineUrl, pollUntil, s1Env, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import { command, heldTask, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir, type FleetAgent } from '../support/s2';
import { app2Target, branchShaIn, glProject2, makeRepoAdmin, mrsIn } from '../support/r4';
import { approveViaApi, bindGitlab, ciFinal, gitOf, glProject, noSecretIn } from '../support/s4';

test('R4-002 | 專案綁定 GitLab project，兩個 GitLab project 同時跑', {
  annotation: [{ type: 'case_id', description: 'R4-002' }, { type: 'requirement_id', description: 'ADR-0019' }],
}, async ({ page, request }, info) => {
  test.setTimeout(1_200_000);
  makeRepoAdmin();
  const admin = await engineLogin(request, 'viewer');
  const target2 = await app2Target(admin);
  const label = `R4-002-${Date.now()}`;
  const A = await seedBoard(request, `${label}-A`);
  const B = await seedBoard(request, `${label}-B`);
  engineAdmin('grant', '--username', s1Env().CC_OWNER_USERNAME, '--project-id', A.projectId, '--role', 'owner');
  bindGitlab(B.projectId);   // B: the sandbox project cc-sandbox/app (admin CLI path)

  // A: the owner binds it to cc-sandbox/app2 in the UI.
  await webLogin(page, 'owner');
  await page.goto(`${engineUrl()}/projects/${A.projectId}/repository`);
  const repo = page.getByTestId('project-repository');
  await expect(repo).toHaveAttribute('data-binding', 'none');
  await page.getByTestId('repo-choice').selectOption(`gitlab:${target2.id}`);
  await page.getByTestId('repo-save').click();
  await expect(repo).toHaveAttribute('data-binding', 'gitlab');
  await expect(page.getByTestId('repo-current')).toContainText('cc-sandbox/app2');
  await checkpoint(page, info, '01-a-bound-to-app2');

  const op = await engineLogin(request, 'operator');
  const main1Before = branchShaIn(glProject(), 'main');
  const main2Before = branchShaIn(glProject2(), 'main');
  const dir = tmpDir('r4-002');
  const both = [A.projectId, B.projectId];
  const crew: FleetAgent[] = [];
  try {
    const ta0 = await heldTask(op, A.projectId, 'R4-002 A 在 app2');
    const tb0 = await heldTask(op, B.projectId, 'R4-002 B 在 app');
    crew.push(registerFleetAgent(dir, 'claude-ai01', both, ['dev']), registerFleetAgent(dir, 'codex-ai01', both, ['review']),
      registerFleetAgent(dir, 'claude-ai02', both, ['validation']));
    startFleetRunner(crew[0], 'success'); startFleetRunner(crew[1], 'review_accept'); startFleetRunner(crew[2], 'validate_pass');
    expect((await command(op, ta0.id, 'ready')).status).toBe(200);
    expect((await command(op, tb0.id, 'ready')).status).toBe(200);

    // once work started, A's repository can no longer change
    await pollUntil(async () => (await op.attempts(ta0.id)).length, (n) => n > 0, { timeoutMs: 120_000, message: 'A dispatched' });
    await page.reload();
    await expect(repo).toHaveAttribute('data-locked', 'true');
    await expect(page.getByTestId('repo-choice')).toHaveCount(0);

    const ta = await pollUntil(() => op.task(ta0.id), (x) => x.state === 'MERGE_PENDING', { timeoutMs: 600_000, message: 'A MERGE_PENDING' });
    const tb = await pollUntil(() => op.task(tb0.id), (x) => x.state === 'MERGE_PENDING', { timeoutMs: 600_000, message: 'B MERGE_PENDING' });
    await ciFinal(op, ta.id);
    await ciFinal(op, tb.id);
    const ga = await pollUntil(() => gitOf(op, ta.id), (g) => g.ops.every((o) => o.state === 'done'), { timeoutMs: 120_000, message: 'A ops done' });
    const gb = await pollUntil(() => gitOf(op, tb.id), (g) => g.ops.every((o) => o.state === 'done'), { timeoutMs: 120_000, message: 'B ops done' });
    expect(ga.ci?.status, 'A pipeline ran in app2').toBe('success');
    expect(gb.ci?.status, 'B pipeline ran in app').toBe('success');

    const devA = (await op.attempts(ta.id)).find((a) => a.stage_kind === 'dev')!;
    const devB = (await op.attempts(tb.id)).find((a) => a.stage_kind === 'dev')!;
    const brA = `agent/${ta.id}/${devA.id}`;
    const brB = `agent/${tb.id}/${devB.id}`;
    expect(mrsIn(glProject2(), brA).map((m) => m.iid), 'A: one MR, in app2').toEqual([ga.mr_iid]);
    expect(mrsIn(glProject(), brA), 'A: nothing in app').toEqual([]);
    expect(mrsIn(glProject(), brB).map((m) => m.iid), 'B: one MR, in app').toEqual([gb.mr_iid]);
    expect(mrsIn(glProject2(), brB), 'B: nothing in app2').toEqual([]);
    expect(branchShaIn(glProject2(), ga.candidate_ref!), 'A candidate branch in app2').toBe(ta.candidate_sha);
    expect(branchShaIn(glProject(), ga.candidate_ref!), 'A candidate branch not in app').toBeNull();
    expect(ga.mr_url ?? '', 'A MR link points at app2').toContain('/cc-sandbox/app2/-/merge_requests/');
    expect(gb.mr_url ?? '', 'B MR link points at app').toContain('/cc-sandbox/app/-/merge_requests/');

    await page.goto(taskPageUrl(A.projectId, ta.id));
    await expect(page.getByTestId('git-panel')).toBeVisible();
    await checkpoint(page, info, '02-a-mr-in-app2');

    // approve both: each merge lands only on its own GitLab project's main
    const owner = await engineLogin(request, 'owner');
    for (const t of [ta, tb]) expect((await approveViaApi(owner, t.merge_approval_id as string)).status).toBe(202);
    type Merged = { merged_sha: string; target_before: string };
    const da = (await pollUntil(() => op.task(ta.id), (x) => x.state === 'DONE', { timeoutMs: 180_000, message: 'A DONE' })) as unknown as { merge_result: Merged };
    const db = (await pollUntil(() => op.task(tb.id), (x) => x.state === 'DONE', { timeoutMs: 180_000, message: 'B DONE' })) as unknown as { merge_result: Merged };
    expect(branchShaIn(glProject2(), 'main'), 'app2 main = A merged').toBe(da.merge_result.merged_sha);
    expect(branchShaIn(glProject(), 'main'), 'app main = B merged').toBe(db.merge_result.merged_sha);
    expect(da.merge_result.target_before, 'A merged onto app2 main').toBe(main2Before);
    expect(db.merge_result.target_before, 'B merged onto app main').toBe(main1Before);
    await page.goto(taskPageUrl(A.projectId, ta.id));
    await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'DONE');
    await checkpoint(page, info, '03-both-done');
    noSecretIn('task page', await page.content());
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'R4-002', a: { task: ta.id, mr: ga.mr_iid, project: glProject2() }, b: { task: tb.id, mr: gb.mr_iid, project: glProject() } }, null, 2) });
  } finally {
    for (const a of crew) stopFleetRunner(a);
  }
});
