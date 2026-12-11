// C1-002 重複 webhook (FR-C1-002, owner W4, profile fake, mode ui). TDD RED until S1 lands.
// Given 已綁定 managed card
// When 同一 event 重送 10 次、刷新頁面
// Then 一個 task、一個命令結果、無重複派工
// Planka 2.3.1 deliveries carry no delivery id (ADR-0010 §4): the engine dedups on sha256(canonical_json(body)).
import fs from 'node:fs';
import { test, expect, checkpoint, rbdDrag } from '../support/fixtures';
import {
  approvedTask, boardUrl, dbCount, dedupKey, engineLogin, guardPage, observeFor, plankaUiLogin, PlankaS1, pollUntil,
  registerAgent, replayWebhook, seedBoard, startRunner, stopRunner, taskPageUrl, uiCard, uiCardIn, uiList, webLogin, type Agent,
} from '../support/s1';

test('C1-002 | 重複 webhook', {
  annotation: [{ type: 'case_id', description: 'C1-002' }, { type: 'requirement_id', description: 'FR-C1-002' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(300_000);
  const label = `C1-002-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const pk = await PlankaS1.login(request);
  const barrier = info.outputPath('barrier.open'); // kept closed: the single attempt stays observable while replays arrive
  let agent: Agent | undefined;
  let runnerStarted = false;
  try {
    agent = registerAgent(info.outputPath('runner.token'), seeded.projectId);
    startRunner(agent, 'barrier', barrier);
    runnerStarted = true;
    const task = await approvedTask(op, seeded.projectId, `${label} 任務`);
    const cardId = task.planka_card_id!;
    const backlogCard = await pk.card(cardId);
    expect(backlogCard.listId).toBe(seeded.lists.backlog);

    // The one real human drag (real Planka → engine delivery).
    await plankaUiLogin(page);
    await page.goto(boardUrl(seeded.boardId));
    await expect(uiCardIn(page, seeded.lists.backlog, cardId)).toBeVisible();
    await checkpoint(page, info, '01-before-drag');
    await rbdDrag(page, uiCard(page, cardId), uiList(page, seeded.lists.ready));
    await pollUntil(() => op.attempts(task.id), (a) => a.length >= 1,
      { timeoutMs: 60_000, message: 'the real Ready drag dispatches an attempt' });
    // Let the engine's own projection settle (RUNNING, card in Running) so its echo deliveries are not counted below.
    await pollUntil(() => op.task(task.id), (t) => t.state === 'RUNNING',
      { timeoutMs: 60_000, message: 'task RUNNING after the real drag (barrier closed)' });
    await pollUntil(() => pk.card(cardId), (c) => c.listId === seeded.lists.running,
      { timeoutMs: 30_000, message: 'card projected to Running before replays' });

    // Build the cardUpdate delivery in the exact captured 2.3.1 shape {event, data:{item, included}, prevData, user}
    // from the authoritative Planka state, then send identical bytes 10 times.
    const moved = await pk.card(cardId);
    const boardData = await pk.get(`/api/boards/${seeded.boardId}`);
    const project = boardData.included.projects[0];
    const listOf = (id: string) => boardData.included.lists.find((l: { id: string }) => l.id === id);
    const me = await pk.me();
    const body = {
      event: 'cardUpdate',
      data: { item: moved, included: { projects: [project], boards: [boardData.item], lists: [listOf(seeded.lists.ready)] } },
      prevData: { item: { ...moved, listId: seeded.lists.backlog, updatedAt: backlogCard.updatedAt, listChangedAt: backlogCard.listChangedAt },
        included: { projects: [project], boards: [boardData.item], lists: [listOf(seeded.lists.backlog)] } },
      user: me,
    };
    const bytes = Buffer.from(JSON.stringify(body), 'utf8');
    const key = dedupKey(body);

    const cmdCount = () => dbCount('select count(*)::int as n from engine.command_results where task_id = $1', [task.id]);
    const inboxCount = () => dbCount(`select count(*)::int as n from engine.inbox where source = 'planka'`);
    const cmdBefore = cmdCount();
    const inboxBefore = inboxCount();

    // Wrong bearer: rejected, records nothing.
    expect(await replayWebhook(request, bytes, 'wrong-token-for-negative-check'), 'wrong bearer → 401').toBe(401);
    expect(inboxCount(), 'rejected delivery not stored in inbox').toBe(inboxBefore);

    expect(await replayWebhook(request, bytes), 'replay #1 accepted').toBe(202);
    const inboxAfterFirst = inboxCount();
    expect(inboxAfterFirst - inboxBefore, 'first replay adds at most one inbox row').toBeLessThanOrEqual(1);
    for (let i = 2; i <= 10; i++) expect(await replayWebhook(request, bytes), `replay #${i} accepted (idempotent 202)`).toBe(202);

    expect(inboxCount(), 'replays #2-#10 add no inbox rows').toBe(inboxAfterFirst);
    expect(dbCount(`select count(*)::int as n from engine.inbox where source = 'planka' and dedup_key = $1`, [key]),
      'exactly one inbox row for sha256(canonical_json(body))').toBe(1);

    // No duplicate dispatch over a bounded window after the replays.
    await observeFor(async () => ({ attempts: (await op.attempts(task.id)).length, cmds: cmdCount() }),
      (v) => v.attempts === 1 && v.cmds === cmdBefore,
      { durationMs: 10_000, intervalMs: 2_000, message: 'still one attempt and no new command results after 10 replays' });
    expect(dbCount('select count(*)::int as n from engine.tasks where planka_card_id = $1', [cardId]), 'one task for the card').toBe(1);
    expect(dbCount('select count(*)::int as n from engine.tasks where project_id = $1', [seeded.projectId]), 'one task in project').toBe(1);
    expect(dbCount(`select count(*)::int as n from engine.command_results where task_id = $1 and response_json->>'state' = 'READY'`, [task.id]),
      'exactly one command result for the ready transition').toBe(1);
    expect(dbCount('select count(*)::int as n from engine.attempts where task_id = $1', [task.id]), 'DB: one attempt').toBe(1);
    expect(dbCount(`select count(*)::int as n from engine.leases l join engine.attempts a on a.id = l.attempt_id
      where a.task_id = $1 and l.released_at is null`, [task.id]), 'DB: one active lease').toBe(1);
    const tasks = (await op.ok<{ items: { id: string; planka_card_id: string | null }[] }>(`/projects/${seeded.projectId}/tasks`)).items;
    expect(tasks.filter((t) => t.planka_card_id === cardId), 'API: one task for the card').toHaveLength(1);

    // UI after refresh: one card on the board, one attempt row.
    await page.reload();
    await expect(uiCard(page, cardId), 'Planka: one card').toHaveCount(1);
    expect((await pk.boardCards(seeded.boardId)).length, 'Planka API: no duplicate projection cards').toBe(1);
    await checkpoint(page, info, '02-planka-after-replays');
    const web = await page.context().newPage();
    guardPage(web, consoleGuard, 'command-center');
    await webLogin(web, 'operator');
    await web.goto(taskPageUrl(seeded.projectId, task.id));
    await web.reload();
    await expect(web.getByTestId('attempt-row'), 'web: one attempt row').toHaveCount(1);
    await expect(web.getByTestId('task-state')).toHaveAttribute('data-state', (await op.task(task.id)).state);
    await checkpoint(web, info, '03-web-one-attempt');

    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'C1-002', task_id: task.id, card_id: cardId, replays: 10, dedup_key: key,
      inbox_delta: inboxCount() - inboxBefore, command_results: cmdBefore }, null, 2) });
  } finally {
    if (agent && runnerStarted) stopRunner(agent);
    if (agent) fs.rmSync(agent.tokenFile, { force: true });
  }
});
