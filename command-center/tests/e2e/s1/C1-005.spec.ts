// C1-005 阻止拖到 Done (FR-C1-005, owner W4, profile fake, mode ui). TDD RED until S1 lands.
// Given managed task 尚未驗收
// When 拖到 Done；另拖一般 unmanaged 卡
// Then managed 拒絕並恢復；一般卡片照常操作
import { test, expect, checkpoint, rbdDrag } from '../support/fixtures';
import {
  approvedTask, boardUrl, dbq, engineLogin, observeFor, plankaUiLogin, PlankaS1, pollUntil, projectedList,
  releaseTask, seedBoard, uiCard, uiCardIn, uiList,
} from '../support/s1';

test('C1-005 | 阻止拖到 Done', {
  annotation: [{ type: 'case_id', description: 'C1-005' }, { type: 'requirement_id', description: 'FR-C1-005' }],
}, async ({ page, request }, info) => {
  test.setTimeout(240_000);
  const label = `C1-005-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const pk = await PlankaS1.login(request);
  const admin = await pk.me();

  // Approved and released (READY), not accepted.
  const approved = await approvedTask(op, seeded.projectId, `${label} 任務`);
  const cardId = approved.planka_card_id!;
  const released = await releaseTask(op, approved);
  expect(released.state, 'released task is READY (approved, released, unaccepted)').toBe('READY');
  const expectedList = seeded.lists[projectedList(released.state)];
  await pollUntil(() => pk.card(cardId), (c) => c.listId === expectedList,
    { timeoutMs: 30_000, message: 'released task projected to Ready' });
  const unmanaged = await pk.createCard(seeded.lists.backlog, `${label} 一般卡片`);

  await plankaUiLogin(page);
  await page.goto(boardUrl(seeded.boardId));
  await expect(uiCardIn(page, expectedList, cardId)).toBeVisible();
  await expect(uiCardIn(page, seeded.lists.backlog, unmanaged.id)).toBeVisible();
  await checkpoint(page, info, '01-before-drag-to-done');

  // Managed card → Done: rejected, moved back, explained by a comment; task state unchanged.
  const dragAt = Date.now();
  await rbdDrag(page, uiCard(page, cardId), uiList(page, seeded.lists.done));
  await pollUntil(() => pk.card(cardId), (c) => c.listId === expectedList,
    { timeoutMs: 30_000, message: 'managed card moved back from Done to its projected list' });
  const rejection = await pollUntil(() => pk.comments(cardId),
    (cs) => cs.some((c) => c.userId !== admin.id && c.text.trim().length > 0 && Date.parse(c.createdAt) >= dragAt - 2_000),
    { timeoutMs: 30_000, message: 'engine left a comment explaining the rejected Done move' });
  const after = await op.task(released.id);
  expect(after.state, 'task state unchanged by the rejected drag').toBe(released.state);
  expect(after.state).not.toBe('DONE');
  expect(dbq<{ state: string }>('select state from engine.tasks where id = $1', [released.id])[0]?.state, 'DB task not DONE').toBe(released.state);
  await page.reload();
  await expect(uiCardIn(page, expectedList, cardId), 'Planka UI: managed card restored').toBeVisible();
  await expect(uiCardIn(page, seeded.lists.done, cardId), 'Planka UI: managed card not in Done').toHaveCount(0);
  await checkpoint(page, info, '02-managed-restored');

  // Unmanaged card → Done: native behaviour, stays in Done across ≥2 reconcile observations.
  await rbdDrag(page, uiCard(page, unmanaged.id), uiList(page, seeded.lists.done));
  await expect(uiCardIn(page, seeded.lists.done, unmanaged.id), 'unmanaged card dropped in Done').toBeVisible();
  await observeFor(async () => ({ list: (await pk.card(unmanaged.id)).listId, managed: (await pk.card(cardId)).listId }),
    (v) => v.list === seeded.lists.done && v.managed === expectedList,
    { durationMs: 12_000, intervalMs: 2_000, message: 'unmanaged card stays in Done; managed card stays restored' });
  expect((await pk.comments(unmanaged.id)).filter((c) => c.userId !== admin.id), 'engine does not comment on unmanaged cards').toHaveLength(0);
  expect((await op.task(released.id)).state, 'managed task still unchanged').toBe(released.state);
  await page.reload();
  await expect(uiCardIn(page, seeded.lists.done, unmanaged.id), 'Planka UI: unmanaged card persisted in Done').toBeVisible();
  await checkpoint(page, info, '03-unmanaged-in-done');

  await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
    case_id: 'C1-005', task_id: released.id, card_id: cardId, unmanaged_card_id: unmanaged.id, task_state: after.state,
    rejection_comments: rejection.filter((c) => c.userId !== admin.id).length }, null, 2) });
});
