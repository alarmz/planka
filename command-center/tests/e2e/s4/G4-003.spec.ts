// G4-003 Review fail-fix-pass (FR-G4-003, owner W6, profile sandbox, mode ui; ADR-0018 §5).
// Given fixture reviewer 有 finding
// When 拒絕→建立 fix attempt→新 commit→重新 review
// Then 舊 review 失效、歷史留存、新候選才可接受
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, pollUntil, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import { command, heldTask, tmpDir } from '../support/s2';
import { bindGitlab, gitOf, mrNotes, startCrew, stopCrew, type Crew } from '../support/s4';

test('G4-003 | Review fail-fix-pass', {
  annotation: [{ type: 'case_id', description: 'G4-003' }, { type: 'requirement_id', description: 'FR-G4-003' }],
}, async ({ page, request }, info) => {
  test.setTimeout(900_000);
  const seeded = await seedBoard(request, `G4-003-${Date.now()}`);
  bindGitlab(seeded.projectId);
  const op = await engineLogin(request, 'operator');
  const owner = await engineLogin(await (await import('@playwright/test')).request.newContext(), 'owner');
  let crew: Crew | undefined;
  try {
    const t0 = await heldTask(op, seeded.projectId, 'G4-003 審查退回後修正', { retry_budget: 3 });
    crew = startCrew(tmpDir('g4-003'), seeded.projectId, { review: 'review_changes_once' });
    expect((await command(op, t0.id, 'ready')).status).toBe(200);
    const first = await pollUntil(() => op.attempts(t0.id), (xs) => xs.some((a) => a.stage_kind === 'review' && a.state === 'succeeded'),
      { timeoutMs: 300_000, message: 'first review' });
    const oldCandidate = (await gitOf(op, t0.id)).candidate_sha;
    const t = await pollUntil(() => op.task(t0.id), (x) => x.state === 'MERGE_PENDING' || x.state === 'NEEDS_ATTENTION',
      { timeoutMs: 600_000, message: 'MERGE_PENDING after the fix' });
    expect(t.state).toBe('MERGE_PENDING');
    expect(t.candidate_sha, 'a new candidate after the fix').not.toBe(oldCandidate);
    const atts = (await op.attempts(t.id)).sort((x, y) => x.seq - y.seq);
    expect(atts.filter((a) => a.stage_kind !== 'validation').map((a) => [a.stage_kind, a.state]), 'history kept').toEqual(
      [['dev', 'succeeded'], ['review', 'succeeded'], ['dev', 'succeeded'], ['review', 'succeeded']]);
    expect(first.length).toBeGreaterThan(0);
    const g = await pollUntil(() => gitOf(op, t.id), (x) => x.ops.filter((o) => o.kind === 'note' && o.state === 'done').length === 2,
      { timeoutMs: 120_000, message: 'both reviews on their MRs' });
    const mrs = g.ops.filter((o) => o.kind === 'ensure_mr').map((o) => o.result.iid as number);
    expect(mrs.length, 'one MR per dev attempt').toBe(2);
    const oldNotes = mrNotes(mrs[0]);
    const newNotes = mrNotes(mrs[1]);
    expect(oldNotes[0].body, 'old review: changes requested with its finding').toContain('changes_requested');
    expect(oldNotes[0].body).toContain('the change has no test');
    expect(oldNotes[0].body).toContain(String(oldCandidate));
    expect(newNotes[0].body, 'new review accepts the NEW candidate').toContain('accept');
    expect(newNotes[0].body).toContain(String(t.candidate_sha));
    const appr = await owner.ok<{ decision: string }>(`/approvals/${t.merge_approval_id}`);
    expect(appr.decision, 'the merge approval binds the latest review of the new candidate').toBe('pending');
    await webLogin(page, 'operator');
    await page.goto(taskPageUrl(seeded.projectId, t.id));
    await expect(page.locator('[data-testid=attempt-row]')).toHaveCount(atts.length, { timeout: 15_000 });
    await expect(page.getByTestId('git-mr')).toHaveAttribute('data-iid', String(mrs[1]));
    await checkpoint(page, info, '01-history-and-new-candidate');
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'G4-003', old_candidate: oldCandidate, new_candidate: t.candidate_sha, mrs, old_note: oldNotes[0].body, new_note: newNotes[0].body }, null, 2) });
  } finally {
    stopCrew(crew);
  }
});
