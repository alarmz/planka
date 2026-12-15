// G4-010 合併後 smoke 失敗 (FR-G4-010, owner W6, profile sandbox, mode ui; ADR-0018 §4).
// Given 已合併 candidate、可注入 smoke failure
// When 觸發失敗並查 release status
// Then 不宣告 Done/release；incident 與受控 revert 選項
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, pollUntil, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import { attentions, command, heldTask, tmpDir } from '../support/s2';
import { approveViaApi, bindGitlab, branchSha, ciFinal, glCommit, startCrew, stopCrew, type Crew } from '../support/s4';

test('G4-010 | 合併後 smoke 失敗', {
  annotation: [{ type: 'case_id', description: 'G4-010' }, { type: 'requirement_id', description: 'FR-G4-010' }],
}, async ({ page, request }, info) => {
  test.setTimeout(900_000);
  const seeded = await seedBoard(request, `G4-010-${Date.now()}`);
  bindGitlab(seeded.projectId);
  const op = await engineLogin(request, 'operator');
  const owner = await engineLogin(await (await import('@playwright/test')).request.newContext(), 'owner');
  let crew: Crew | undefined;
  let taskId = '';
  try {
    const t0 = await heldTask(op, seeded.projectId, 'G4-010 合併後 smoke 失敗');
    taskId = t0.id;
    // the change deletes docs/RELEASE.md: CI does not cover it (passes), the post-merge smoke requires it (fails)
    crew = startCrew(tmpDir('g4-010'), seeded.projectId, { dev: 'smoke_break_release' });
    expect((await command(op, t0.id, 'ready')).status).toBe(200);
    const t = await pollUntil(() => op.task(t0.id), (x) => x.state === 'MERGE_PENDING', { timeoutMs: 600_000, message: 'MERGE_PENDING' });
    expect((await ciFinal(op, t.id, t.candidate_sha as string)).ci!.status, 'CI passed (does not cover docs/)').toBe('success');
    const mainBefore = branchSha('main');
    expect((await approveViaApi(owner, t.merge_approval_id as string)).status).toBe(202);
    const bad = await pollUntil(() => op.task(t.id), (x) => ['DONE', 'NEEDS_ATTENTION'].includes(x.state), { timeoutMs: 180_000, message: 'after merge' });
    const m = bad.merge_result as { merged: boolean; merged_sha: string; smoke: { status: string; checks: { name: string; ok: boolean; missing?: string[] }[] } };
    expect(bad.state, 'never DONE when post-merge smoke fails').toBe('NEEDS_ATTENTION');
    expect(m.merged && m.merged_sha === t.candidate_sha, 'it was merged (read back)').toBe(true);
    expect(m.smoke.status).toBe('fail');
    expect(m.smoke.checks.find((c) => c.name === 'required_paths'), 'smoke names the missing release file')
      .toMatchObject({ ok: false, missing: ['docs/RELEASE.md'] });
    const incident = (await attentions(op)).find((a) => a.dedup_key === `task:${t.id}:post_merge_smoke_failed` && a.state === 'open');
    expect(incident, 'an incident (attention) is open for the task').toBeTruthy();

    // operator sees release blocked, no revert option; owner gets the controlled revert
    await webLogin(page, 'operator');
    await page.goto(taskPageUrl(seeded.projectId, t.id));
    await expect(page.getByTestId('git-release-blocked')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('git-revert'), 'no revert for an operator').toHaveCount(0);
    expect((await op.post(`/tasks/${t.id}/git/revert`, {})).status, 'operator revert refused').toBe(403);
    // switch user with no app page open: a background poll racing the cleared cookie would log a 401 (seen in G4-010, f248ad17)
    await page.goto('about:blank');
    await page.context().clearCookies();
    await webLogin(page, 'owner');
    await page.goto(taskPageUrl(seeded.projectId, t.id));
    await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'NEEDS_ATTENTION');
    await expect(page.getByTestId('merge-result')).toHaveAttribute('data-smoke', 'fail');
    await expect(page.getByTestId('git-revert')).toBeVisible();
    await checkpoint(page, info, '01-release-blocked-incident-revert-offered');
    await page.getByTestId('git-revert').click();
    const rv = (await pollUntil(() => op.task(t.id), (x) => !!(x.merge_result as { revert?: unknown })?.revert, { timeoutMs: 180_000, message: 'revert recorded' }))
      .merge_result as { revert: { sha: string; main_before: string } };
    expect(branchSha('main'), 'GitLab main is the revert commit').toBe(rv.revert.sha);
    expect(glCommit(rv.revert.sha).parent_ids, 'revert is a new commit on top of the merge (history kept)').toEqual([t.candidate_sha]);
    expect(rv.revert.main_before).toBe(t.candidate_sha);
    expect(mainBefore).toBe(t.target_sha);
    expect((await op.task(t.id)).state, 'a revert never declares DONE').toBe('NEEDS_ATTENTION');
    await page.reload();
    await expect(page.getByTestId('git-release-blocked')).toContainText('已 revert', { timeout: 15_000 });
    await expect(page.getByTestId('git-revert')).toHaveCount(0);
    await checkpoint(page, info, '02-controlled-revert-on-main');
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'G4-010', merged: m.merged_sha, smoke: m.smoke, revert: rv.revert, incident: incident?.dedup_key }, null, 2) });
  } finally {
    stopCrew(crew);
    // never leave the shared sandbox main broken: if this case failed after the merge but before its revert, revert now
    const cur = taskId ? await op.task(taskId) : null;
    const mr = cur?.merge_result as { smoke?: { status: string }; revert?: unknown } | null | undefined;
    if (mr?.smoke?.status === 'fail' && !mr.revert) {
      await owner.post(`/tasks/${taskId}/git/revert`, {});
      await pollUntil(() => op.task(taskId), (x) => !!(x.merge_result as { revert?: unknown })?.revert, { timeoutMs: 180_000, message: 'cleanup revert' });
    }
  }
});
