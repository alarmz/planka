// G4-001 真 GitLab MR 與保護 main (FR-G4-001, owner W6, profile sandbox, mode ui; ADR-0018).
// Given 核准 sandbox repo 及 broker
// When fixture 產生 commit、broker push/create MR、查遠端
// Then 唯一正確 MR/branch；禁止 agent push main、無 token 洩漏
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, pollUntil, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import { command, heldTask, tmpDir } from '../support/s2';
import { bindGitlab, branchSha, ciFinal, expectGitPanel, gitOf, gl, glProject, mrsFor, noSecretIn, startCrew, stopCrew, type Crew } from '../support/s4';

test('G4-001 | 真 GitLab MR 與保護 main', {
  annotation: [{ type: 'case_id', description: 'G4-001' }, { type: 'requirement_id', description: 'FR-G4-001' }],
}, async ({ page, request }, info) => {
  test.setTimeout(900_000);
  const seeded = await seedBoard(request, `G4-001-${Date.now()}`);
  bindGitlab(seeded.projectId);
  const op = await engineLogin(request, 'operator');
  const mainBefore = branchSha('main');
  let crew: Crew | undefined;
  try {
    const t0 = await heldTask(op, seeded.projectId, 'G4-001 broker 建 MR');
    crew = startCrew(tmpDir('g4-001'), seeded.projectId);
    expect((await command(op, t0.id, 'ready')).status).toBe(200);
    const t = await pollUntil(() => op.task(t0.id), (x) => x.state === 'MERGE_PENDING', { timeoutMs: 600_000, message: 'MERGE_PENDING' });
    await ciFinal(op, t.id);
    // the review note is posted asynchronously by the outbox: every broker op finishes (none failed, none stuck)
    const g = await pollUntil(() => gitOf(op, t.id), (x) => x.ops.every((o) => o.state === 'done'), { timeoutMs: 60_000, message: 'all broker ops done' });
    const devAttempt = (await op.attempts(t.id)).find((a) => a.stage_kind === 'dev')!;
    const agentBranch = `agent/${t.id}/${devAttempt.id}`;
    const mrs = mrsFor(agentBranch);
    expect(mrs.map((m) => m.iid), 'exactly one MR for the attempt branch').toEqual([g.mr_iid]);
    expect(mrs[0].description, 'MR carries the broker operation marker').toContain('cc-op:');
    expect(branchSha(agentBranch), 'agent branch = the attempt head (pushed by the broker)').toMatch(/^[0-9a-f]{40}$/);
    expect(branchSha(g.candidate_ref!), 'candidate branch = the exact candidate').toBe(t.candidate_sha);
    expect(branchSha('main'), 'nothing reached main before approval').toBe(mainBefore);
    const prot = gl<{ name: string; allow_force_push: boolean; push_access_levels: { access_level: number }[] }[]>(
      'GET', `/projects/${glProject()}/protected_branches`, { asRoot: true }).find((b) => b.name === 'main')!;
    expect(prot.allow_force_push, 'main: force push forbidden').toBe(false);
    expect(prot.push_access_levels.map((l) => l.access_level), 'main: only Maintainers (the broker) may push').toEqual([40]);
    const users = gl<{ username: string }[]>('GET', '/users?per_page=100', { asRoot: true }).map((u) => u.username);
    expect(users.filter((u) => /claude|codex/.test(u)), 'agent accounts have no GitLab identity (cannot push at all)').toEqual([]);

    await webLogin(page, 'operator');
    await page.goto(taskPageUrl(seeded.projectId, t.id));
    await expectGitPanel(page, g);
    await checkpoint(page, info, '01-mr-and-candidate-branch');
    noSecretIn('task page', await page.content());
    noSecretIn('/tasks/{id}/git', JSON.stringify(await gitOf(op, t.id)));
    noSecretIn('attempts', JSON.stringify(await op.attempts(t.id)));
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'G4-001', mr_iid: g.mr_iid, agent_branch: agentBranch, candidate_ref: g.candidate_ref, main_unchanged: true }, null, 2) });
  } finally {
    stopCrew(crew);
  }
});
