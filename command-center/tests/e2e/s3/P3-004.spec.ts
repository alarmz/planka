// P3-004 依賴阻塞與解除 (FR-P3-004, owner W2, profile fake, mode ui). TDD RED until S3 lands (ADR-0012 §4, §5).
// Given A→B→C，B/C ready request
// When 驗收 A、觀察 B，再驗收 B
// Then 前置未 Done 不派工；有效 Done 後正確解除
// SPEC §3.2 card detail (v1): A's Planka card links to its Command Center page and carries one comment per stage result.
// ADR-0013 §1: 「有效 Done」= SPEC §5 DONE: protected merge of the validated candidate, read back from git, post-merge smoke PASS.
import { request as pwRequest } from '@playwright/test';
import { test, expect, checkpoint } from '../support/fixtures';
import { brief, dbq, engineLogin, engineUrl, guardPage, observeFor, PlankaS1, pollUntil, s1Env, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import { attemptsOf, command, tmpDir } from '../support/s2';
import {
  approveMerge, approvedDag, expectRealMerge, graph, grant, mainSha, proposalFixture, repoBind, startPipeline, stopPipeline,
  type MergeResult, type Pipeline,
} from '../support/s3';

test('P3-004 | 依賴阻塞與解除', {
  annotation: [{ type: 'case_id', description: 'P3-004' }, { type: 'requirement_id', description: 'FR-P3-004' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(420_000);
  const label = `P3-004-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  grant('owner', seeded.projectId);
  repoBind(seeded.projectId);
  const op = await engineLogin(request, 'operator');
  const ownerCtx = await pwRequest.newContext();
  const owner = await engineLogin(ownerCtx, 'owner');
  const { tasks } = await approvedDag(op, owner, seeded.projectId, `${label} 鏈`, proposalFixture('chain3'));
  const [A, B, C] = [tasks.A, tasks.B, tasks.C];

  // Ready requests on B and C while their prerequisites are not DONE: both BLOCKED with explicit reasons.
  for (const t of [B, C]) {
    const r = await command(op, t.id, 'ready');
    expect(r.status, `ready request ${t.id}: ${brief(r.body)}`).toBe(200);
  }
  expect((await op.task(B.id)).state).toBe('BLOCKED');
  expect((await op.task(B.id)).block_reasons).toEqual([`waiting_on:${A.id}`]);
  expect((await op.task(C.id)).block_reasons).toEqual([`waiting_on:${B.id}`]);
  expect((await command(op, A.id, 'ready')).status).toBe(200);
  await webLogin(page, 'operator');
  await page.goto(taskPageUrl(seeded.projectId, B.id));
  await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'BLOCKED');
  await expect(page.getByTestId('block-reasons')).toHaveAttribute('data-reasons', `waiting_on:${A.id}`);
  await page.goto(`${engineUrl()}/projects/${seeded.projectId}/graph`);
  await expect(page.locator(`[data-testid=graph-node][data-task-id="${B.id}"]`)).toHaveAttribute('data-blocked-by', A.id);
  await expect(page.getByTestId('critical-path')).toHaveAttribute('data-task-ids', [A.id, B.id, C.id].join(','));
  await checkpoint(page, info, '01-b-c-blocked');

  let pipe: Pipeline | undefined;
  try {
    pipe = startPipeline(tmpDir('p3-004'), [seeded.projectId]);
    // A runs dev → review (different identity) → validation (third identity) → MERGE_PENDING. B is never dispatched meanwhile.
    const held = await observeFor(() => op.task(B.id), (t) => t.state === 'BLOCKED',
      { durationMs: 20_000, intervalMs: 2_000, message: 'B stays BLOCKED while A is in progress' });
    expect(held.state).toBe('BLOCKED');
    const aPending = await pollUntil(() => op.task(A.id), (t) => t.state === 'MERGE_PENDING', { timeoutMs: 150_000, message: 'A reached MERGE_PENDING' });
    const aCand = aPending as unknown as { candidate_sha: string; target_sha: string; candidate_tree: string };
    expect(aCand.candidate_sha, 'A has a validated candidate').toMatch(/^[0-9a-f]{40}$/);
    expect(mainSha(seeded.projectId), 'A not merged before the owner approves').toBe(aCand.target_sha);
    expect(attemptsOf(B.id), 'B never dispatched before A is DONE').toHaveLength(0);
    const aAtt = dbq<{ stage_kind: string; agent_id: string }>(
      'select stage_kind, agent_id::text from engine.attempts where task_id = $1 order by seq', [A.id]);
    expect(aAtt.map((x) => [x.stage_kind, x.agent_id])).toEqual([
      ['dev', pipe.dev.agentId], ['review', pipe.reviewer.agentId], ['validation', pipe.validator.agentId]]);

    // The owner approves A's merge in the UI → A DONE → B released and dispatched.
    const ownerPage = await page.context().browser()!.newPage();
    guardPage(ownerPage, consoleGuard, 'owner');  // SPEC §9.3: every page (internal review R9)
    await webLogin(ownerPage, 'owner');
    await ownerPage.goto(taskPageUrl(seeded.projectId, A.id));
    await ownerPage.getByTestId('merge-approve').click();
    await expect(ownerPage.getByTestId('task-state')).toHaveAttribute('data-state', 'DONE', { timeout: 30_000 });
    await expect(ownerPage.getByTestId('merge-result')).toHaveAttribute('data-repo', 'local');
    await expect(ownerPage.getByTestId('merge-result')).toHaveAttribute('data-merged-sha', aCand.candidate_sha);
    await expect(ownerPage.getByTestId('merge-result')).toHaveAttribute('data-smoke', 'pass');
    expectRealMerge(seeded.projectId, (await op.task(A.id)).merge_result as MergeResult, aCand);
    await checkpoint(ownerPage, info, '02-a-done-merged');
    // The Planka card of A tells the story without opening Command Center (SPEC §3.2): link + one note per stage result.
    const pk = await PlankaS1.login(request);
    const aCard = String((await op.task(A.id)).planka_card_id);
    const desc = String((await pk.card(aCard)).description ?? '');
    expect(desc.split('\n')[0], 'marker stays the first line').toBe(`cc-task:${A.id}`);
    expect(desc, 'card links to the Command Center task page').toContain(taskPageUrl(seeded.projectId, A.id));
    const svc = s1Env().CC_PLANKA_SERVICE_USER_ID;
    expect(svc, 'service user id known').toMatch(/^\d+$/);
    const notes = await pollUntil(async () => (await pk.comments(aCard)).filter((c) => c.text.includes('cc-event:')),
      (n) => n.some((c) => c.text.includes('已合併')), { timeoutMs: 30_000, message: 'merge note on the card' });
    expect(notes.every((c) => c.userId === svc), 'notes written by the Engine service user').toBe(true);
    const texts = [...notes].sort((x, y) => x.createdAt.localeCompare(y.createdAt)).map((c) => c.text);
    const order = ['開發完成', '審查通過', '驗證通過', '已合併'].map((k) => texts.findIndex((t) => t.includes(k)));
    expect(order.every((i) => i >= 0), `one note per stage: ${JSON.stringify(texts)}`).toBe(true);
    expect([...order].sort((x, y) => x - y), 'notes in stage order').toEqual(order);
    expect(texts[order[0]], 'dev note names the candidate').toContain(aCand.candidate_sha.slice(0, 12));
    expect(texts[order[3]], 'merge note names the merged commit and smoke').toContain(aCand.candidate_sha.slice(0, 12));
    expect(texts[order[3]]).toContain('smoke 通過');
    const markers = notes.map((c) => /cc-event:(\S+)/.exec(c.text)?.[1]);
    expect(new Set(markers).size, 'no duplicate notes').toBe(markers.length);
    expect(texts.every((t) => t.length <= 2000), 'notes stay short (no logs on the card)').toBe(true);
    await ownerPage.close();
    const bRel = await pollUntil(() => op.task(B.id), (t) => !['BLOCKED'].includes(t.state),
      { timeoutMs: 30_000, message: 'B unblocked after A DONE' });
    expect(['READY', 'LEASED', 'RUNNING', 'REVIEW_QUEUED', 'REVIEWING']).toContain(bRel.state);
    expect((await op.task(C.id)).state, 'C still waits for B').toBe('BLOCKED');
    const bDev = await pollUntil(async () => dbq<{ base_sha: string | null }>(
      "select base_sha from engine.attempts where task_id = $1 and stage_kind = 'dev' order by seq limit 1", [B.id]),
    (r) => r.length === 1, { timeoutMs: 30_000, message: 'B dev attempt created' });
    expect(bDev[0].base_sha, 'B is built on main after A was merged').toBe(aCand.candidate_sha);
    await page.goto(`${engineUrl()}/projects/${seeded.projectId}/graph`);
    await expect(page.locator(`[data-testid=graph-node][data-task-id="${A.id}"]`)).toHaveAttribute('data-state', 'DONE');
    await expect(page.locator(`[data-testid=graph-node][data-task-id="${C.id}"]`)).toHaveAttribute('data-blocked-by', B.id);
    await checkpoint(page, info, '03-b-released-c-blocked');

    // Validate B → DONE → C released. While B awaits its merge, C is never dispatched; once B is DONE, C may be dispatched
    // at once, so "before B DONE" is checked against B's DONE transition time, not against the moment the test looks.
    await pollUntil(() => op.task(B.id), (t) => t.state === 'MERGE_PENDING', { timeoutMs: 150_000, message: 'B reached MERGE_PENDING' });
    expect(attemptsOf(C.id), 'C not dispatched while B is not DONE').toHaveLength(0);
    expect((await op.task(C.id)).state, 'C still BLOCKED while B awaits its merge').toBe('BLOCKED');
    await approveMerge(owner, B.id, 30_000);
    const bDoneAt = dbq<{ at: string }>(`select min(created_at)::text at from engine.outbox
      where aggregate_id::text = $1 and type = 'task.transitioned' and payload->>'to' = 'DONE'`, [B.id])[0].at;
    expect(bDoneAt, 'B DONE transition recorded').toBeTruthy();
    expect(dbq<{ n: number }>('select count(*)::int n from engine.attempts where task_id = $1 and created_at < $2::timestamptz',
      [C.id, bDoneAt])[0].n, 'no attempt of C created before B DONE').toBe(0);
    const cRel = await pollUntil(() => op.task(C.id), (t) => t.state !== 'BLOCKED', { timeoutMs: 30_000, message: 'C unblocked after B DONE' });
    expect(cRel.block_reasons ?? []).toEqual([]);
    await pollUntil(() => op.task(C.id), (t) => ['RUNNING', 'REVIEW_QUEUED', 'REVIEWING', 'VALIDATION_QUEUED', 'VALIDATING', 'MERGE_PENDING'].includes(t.state),
      { timeoutMs: 60_000, message: 'C dispatched after release' });
    await page.goto(taskPageUrl(seeded.projectId, C.id));
    await expect(page.getByTestId('block-reasons')).toHaveCount(0);
    await checkpoint(page, info, '04-c-released');
    const g = await graph(op, seeded.projectId);
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'P3-004', A: A.id, B: B.id, C: C.id, a_attempts: aAtt, graph_states: g.nodes.map((n) => [n.id, n.state]) }, null, 2) });
  } finally {
    stopPipeline(pipe);
    await ownerCtx.dispose();
  }
});
