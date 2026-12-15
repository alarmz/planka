// P3-003 任務拆解原子化 (FR-P3-003, owner W7, profile fake, mode ui). TDD RED until S3 lands (ADR-0012 §3).
// Given approved spec、fixture DAG proposal
// When 確認兩次或模擬回應遺失後重送
// Then 只建立一組 DAG，錯誤 proposal 不部分寫入
import { request as pwRequest } from '@playwright/test';
import { test, expect, checkpoint } from '../support/fixtures';
import { brief, dbq, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { approveRevision, createSpec, grant, materialize, proposalFixture, saveRevision, type Proposal } from '../support/s3';

const tasksOf = (revId: string) => dbq<{ id: string; proposal_key: string }>(
  'select id::text, proposal_key from engine.tasks where spec_revision_id = $1 order by proposal_key', [revId]);
const depsOf = (revId: string) => dbq<{ n: number }>(`select count(*)::int n from engine.dependencies d join engine.tasks t on t.id = d.task_id
  where t.spec_revision_id = $1`, [revId])[0].n;

test('P3-003 | 任務拆解原子化', {
  annotation: [{ type: 'case_id', description: 'P3-003' }, { type: 'requirement_id', description: 'FR-P3-003' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(180_000);
  // SPEC §9.3: errors this case provokes on purpose through the UI.
  consoleGuard.allow(/Failed to load resource: net::ERR_FAILED$/, 'step 2: the test aborts the first materialize response (lost response)');
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 422 \(Unprocessable Entity\)$/,
    'step 4: invalid proposals (bad_tail, cyclic) are rejected whole by the server (the case under test)');
  const label = `P3-003-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  grant('owner', seeded.projectId);
  const op = await engineLogin(request, 'operator');
  const ownerCtx = await pwRequest.newContext();
  const owner = await engineLogin(ownerCtx, 'owner');
  const approved = async (title: string, p: Proposal) => {
    const s = await createSpec(op, seeded.projectId, `${label} ${title}`);
    const r = await saveRevision(op, s.id, { content_markdown: `# ${title}`, proposal: p });
    const a = await approveRevision(owner, r.id);
    expect(a.status, `approve ${title}: ${brief(a.body)}`).toBe(200);
    return { spec: s, rev: r };
  };
  await webLogin(page, 'operator');

  // 1. Confirm twice (double click): exactly one DAG.
  const one = await approved('雙擊確認', proposalFixture('chain3'));
  await page.goto(`${engineUrl()}/specs/${one.spec.id}`);
  await page.getByTestId('materialize-btn').dblclick();
  await expect(page.getByTestId('materialize-result')).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(2_000); // let a second request (if the UI sent one) finish
  expect(tasksOf(one.rev.id).map((t) => t.proposal_key), 'one task per proposal item').toEqual(['A', 'B', 'C']);
  expect(depsOf(one.rev.id), 'A→B→C: two edges').toBe(2);
  const ids1 = tasksOf(one.rev.id).map((t) => t.id);
  // A different key later (another operator click) replays the same DAG, never a second one.
  const replay = await materialize(op, one.rev.id);
  expect(replay.status).toBe(200);
  expect(replay.body.replayed, 'second confirm is a replay').toBe(true);
  expect(replay.body.items.map((t) => t.id).sort()).toEqual([...ids1].sort());
  expect(tasksOf(one.rev.id)).toHaveLength(3);
  await checkpoint(page, info, '01-double-confirm-one-dag');

  // 2. Response lost after the server committed: the UI retries and gets the same DAG.
  const two = await approved('回應遺失', proposalFixture('chain3'));
  let dropped = 0;
  await page.route('**/api/v1/spec-revisions/*/materialize', async (route) => {
    if (dropped === 0) {
      dropped += 1;
      await route.fetch();          // the request reaches the Engine and commits …
      await route.abort('failed');  // … but the browser never sees the response
      return;
    }
    await route.continue();
  });
  await page.goto(`${engineUrl()}/specs/${two.spec.id}`);
  await page.getByTestId('materialize-btn').click();
  await expect(page.getByTestId('error-banner'), 'UI reports the lost response').toBeVisible({ timeout: 15_000 });
  expect(tasksOf(two.rev.id), 'server committed despite the lost response').toHaveLength(3);
  await page.getByTestId('materialize-btn').click();
  await expect(page.getByTestId('materialize-result')).toBeVisible({ timeout: 15_000 });
  const shown = (await page.getByTestId('materialize-result').getAttribute('data-task-ids'))!.split(',').sort();
  expect(shown, 'retry shows the same tasks').toEqual(tasksOf(two.rev.id).map((t) => t.id).sort());
  expect(tasksOf(two.rev.id)).toHaveLength(3);
  await page.unroute('**/api/v1/spec-revisions/*/materialize');
  await checkpoint(page, info, '02-lost-response-retry');

  // 3. Same Idempotency-Key with a different payload is a conflict, not a second write.
  const key = `t-${crypto.randomUUID()}`;
  const three = await approved('同鍵不同內容', proposalFixture('chain3'));
  const first = await materialize(op, three.rev.id, key);
  expect(first.status).toBe(200);
  const clash = await op.call('POST', `/spec-revisions/${three.rev.id}/materialize`,
    { data: { proposal_digest: 'a'.repeat(64), expected_version: 1 }, headers: { 'Idempotency-Key': key } });
  expect(clash.status, 'same key + different payload').toBe(409);
  expect(tasksOf(three.rev.id)).toHaveLength(3);

  // 4. Invalid proposals (tail references a missing key; a cycle) are rejected whole: no partial tasks or edges.
  for (const [name, reason] of [['bad_tail', 'unknown_key'], ['cyclic', 'cycle']] as const) {
    const bad = await approved(`錯誤提案 ${name}`, proposalFixture(name));
    await page.goto(`${engineUrl()}/specs/${bad.spec.id}`);
    await page.getByTestId('materialize-btn').click();
    await expect(page.getByTestId('error-banner'), `UI shows why ${name} was rejected`).toContainText(reason);
    const r = await materialize(op, bad.rev.id);
    expect([r.status, (r.body as unknown as { code?: string }).code]).toEqual([422, 'invalid_proposal']);
    expect(tasksOf(bad.rev.id), `${name}: nothing written`).toHaveLength(0);
    expect(dbq<{ n: number }>('select count(*)::int n from engine.materializations where revision_id = $1', [bad.rev.id])[0].n).toBe(0);
    await checkpoint(page, info, `03-rejected-${name}`);
  }
  await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
    case_id: 'P3-003', double_click: ids1, lost_response_dropped: dropped }, null, 2) });
  await ownerCtx.dispose();
});
