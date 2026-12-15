// P3-002 核准版本及修改失效 (FR-P3-002, owner W7, profile fake, mode ui). TDD RED until S3 lands (ADR-0012 §1, §2).
// Given 草稿和 owner
// When 未核准派工，核准，修改規格再派工
// Then 未核准拒絕；核准綁 digest；修改後需重新核准
import { request as pwRequest } from '@playwright/test';
import { test, expect, checkpoint } from '../support/fixtures';
import { brief, dbq, engineLogin, engineUrl, guardPage, seedBoard, webLogin } from '../support/s1';
import { command } from '../support/s2';
import { approveRevision, createSpec, grant, proposalFixture, revision, saveRevision, userOf } from '../support/s3';

test('P3-002 | 核准版本及修改失效', {
  annotation: [{ type: 'case_id', description: 'P3-002' }, { type: 'requirement_id', description: 'FR-P3-002' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(180_000);
  // SPEC §9.3: the case drives the UI into a refusal on purpose (materialize of an unapproved revision → 409 revision_not_approved).
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 409 \(Conflict\)$/,
    'step 1: the UI materialize of an unapproved revision is refused by the server (the case under test)');
  const label = `P3-002-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  grant('owner', seeded.projectId);
  const op = await engineLogin(request, 'operator');
  const ownerCtx = await pwRequest.newContext();
  const owner = await engineLogin(ownerCtx, 'owner');

  const spec = await createSpec(op, seeded.projectId, `${label} 規格`);
  const rev1 = await saveRevision(op, spec.id, { content_markdown: '# v1\n\n第一版', proposal: proposalFixture('chain3') });
  expect(rev1.status).toBe('draft');

  // 1. Not approved → cannot be executed: materialize is refused in the UI, nothing is created.
  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/specs/${spec.id}`);
  await page.getByTestId('materialize-btn').click();
  await expect(page.getByTestId('error-banner'), 'UI explains the refusal').toContainText(/核准/);
  const tasksOf = () => dbq<{ n: number }>('select count(*)::int n from engine.tasks where spec_revision_id = $1', [rev1.id])[0].n;
  expect(tasksOf(), 'no task from an unapproved revision').toBe(0);
  const m0 = await op.post(`/spec-revisions/${rev1.id}/materialize`, { proposal_digest: '0'.repeat(64), expected_version: rev1.version });
  expect([m0.status, (m0.body as { code?: string }).code]).toEqual([409, 'revision_not_approved']);
  await checkpoint(page, info, '01-unapproved-refused');

  // 2. Approval: only the owner, not the author, and only for the exact digest.
  const byOp = await approveRevision(op, rev1.id);
  expect(byOp.status, `operator (author) cannot approve: ${brief(byOp.body)}`).toBe(403);
  const wrong = await approveRevision(owner, rev1.id, { digest: 'f'.repeat(64) });
  expect([wrong.status, (wrong.body as { code?: string }).code]).toEqual([409, 'digest_mismatch']);
  const ownerPage = await page.context().browser()!.newPage();
  guardPage(ownerPage, consoleGuard, 'owner');  // SPEC §9.3: every page (internal review R9)
  await webLogin(ownerPage, 'owner');
  await ownerPage.goto(`${engineUrl()}/specs/${spec.id}`);
  await ownerPage.getByTestId('approve-reason').fill('內容確認無誤');
  await ownerPage.getByTestId('approve-btn').click();
  const r1row = ownerPage.locator('[data-testid=revision-row][data-revision="1"]');
  await expect(r1row).toHaveAttribute('data-status', 'approved', { timeout: 15_000 });
  await expect(r1row).toHaveAttribute('data-digest', rev1.content_digest);
  const appr = dbq<{ approver: string; digest: string; policy_version: string; decision: string; reason: string }>(
    `select approver, digest, policy_version, decision, reason from engine.approvals where subject = $1`, [`spec_revision:${rev1.id}`]);
  expect(appr, 'one approval record bound to the digest').toHaveLength(1);
  expect(appr[0]).toMatchObject({ digest: rev1.content_digest, decision: 'approve', reason: '內容確認無誤' });
  expect(appr[0].approver).toContain(userOf('owner'));
  await checkpoint(ownerPage, info, '02-approved-by-owner');

  // 3. Approved → materialize → tasks can be released.
  await page.reload();
  await page.getByTestId('materialize-btn').click();
  await expect(page.getByTestId('materialize-result')).toHaveAttribute('data-task-ids', /[0-9a-f-]{36}(,[0-9a-f-]{36}){2}/);
  expect(tasksOf()).toBe(3);
  const tasks = dbq<{ id: string; proposal_key: string; state: string }>(
    'select id::text, proposal_key, state from engine.tasks where spec_revision_id = $1 order by proposal_key', [rev1.id]);
  expect(tasks.map((t) => [t.proposal_key, t.state])).toEqual([['A', 'HOLD'], ['B', 'HOLD'], ['C', 'HOLD']]);
  const [A, , C] = tasks;
  const relA = await command(op, A.id, 'ready');
  expect(relA.status, `ready A after approval: ${brief(relA.body)}`).toBe(200);

  // 4. Edit the spec: a new revision. Approved revision 1 stays immutable; dispatch of not-started work needs re-approval.
  await page.getByTestId('draft-editor').fill('# v2\n\n第二版：新增欄位');
  await page.getByTestId('draft-save').click();
  await expect(page.locator('[data-testid=revision-row][data-revision="2"]')).toHaveAttribute('data-status', 'draft');
  expect((await revision(op, rev1.id)).content_digest, 'approved revision 1 unchanged').toBe(rev1.content_digest);
  const relC = await command(op, C.id, 'ready');
  expect([relC.status, (relC.body as { code?: string }).code], 'changed spec needs re-approval').toEqual([422, 'spec_revision_changed']);
  const again = await approveRevision(owner, rev1.id);
  expect([again.status, (again.body as { code?: string }).code], 'old revision can no longer be approved').toEqual([409, 'not_latest']);
  await checkpoint(page, info, '03-modified-needs-reapproval');

  // 5. Re-approve revision 2; revision 1 is superseded; C is re-planned onto revision 2 and can then be released.
  const rev2 = (await op.ok<{ items: { id: string; revision: number }[] }>(`/specs/${spec.id}/revisions`)).items.find((r) => r.revision === 2)!;
  const ap2 = await approveRevision(owner, rev2.id);
  expect(ap2.status, `approve rev2: ${brief(ap2.body)}`).toBe(200);
  expect((await revision(op, rev1.id)).status).toBe('superseded');
  expect((await command(op, C.id, 'ready')).status, 'still bound to the superseded revision').toBe(422);
  const rp = await command(op, C.id, 'replan');
  expect(rp.status, `replan: ${brief(rp.body)}`).toBe(200);
  expect((await op.task(C.id)).spec_revision_id).toBe(rev2.id);
  const relC2 = await command(op, C.id, 'ready');
  expect(relC2.status, `ready after replan: ${brief(relC2.body)}`).toBe(200);
  // Work released under revision 1 is not silently switched to the new revision.
  expect((await op.task(A.id)).spec_revision_id, 'released task keeps its approved revision').toBe(rev1.id);
  await page.reload();
  await expect(page.locator('[data-testid=revision-row][data-revision="1"]')).toHaveAttribute('data-status', 'superseded');
  await expect(page.locator('[data-testid=revision-row][data-revision="2"]')).toHaveAttribute('data-status', 'approved');
  await checkpoint(page, info, '04-reapproved');
  await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
    case_id: 'P3-002', spec: spec.id, rev1: rev1.id, rev2: rev2.id, tasks }, null, 2) });
  await ownerPage.close();
  await ownerCtx.dispose();
});
