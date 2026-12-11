// C1-001 卡片到 runner 垂直切片 (FR-C1-001, owner W2, profile fake, mode ui). TDD RED until S1 lands.
// Given 核准卡片、可用 fixture runner，設可控 barrier
// When 拖至 Ready，觀察執行，再解除 barrier
// Then 一個 attempt、正確狀態投影、lease 釋放；未驗收不可 Done
import fs from 'node:fs';
import { test, expect, checkpoint, rbdDrag } from '../support/fixtures';
import {
  approvedTask, boardUrl, dbCount, dbq, engineLogin, guardPage, observeFor, plankaUiLogin, PlankaS1, pollUntil,
  registerAgent, seedBoard, startRunner, stopRunner, taskPageUrl, uiCard, uiCardIn, uiList, webLogin, type Agent,
} from '../support/s1';

test('C1-001 | 卡片到 runner 垂直切片', {
  annotation: [{ type: 'case_id', description: 'C1-001' }, { type: 'requirement_id', description: 'FR-C1-001' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(300_000);
  const label = `C1-001-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const pk = await PlankaS1.login(request);
  const barrier = info.outputPath('barrier.open');
  expect(fs.existsSync(barrier), 'barrier starts closed').toBe(false);
  let agent: Agent | undefined;
  let runnerStarted = false;
  try {
    agent = registerAgent(info.outputPath('runner.token'), seeded.projectId);
    startRunner(agent, 'barrier', barrier);
    runnerStarted = true;

    const task = await approvedTask(op, seeded.projectId, `${label} 任務`);
    const cardId = task.planka_card_id!;
    expect((await pk.card(cardId)).listId, 'HOLD task projected to Backlog (API)').toBe(seeded.lists.backlog);

    // Planka UI: the projection card is in Backlog; the human drags it to Ready.
    await plankaUiLogin(page);
    await page.goto(boardUrl(seeded.boardId));
    const card = uiCard(page, cardId);
    await expect(uiCardIn(page, seeded.lists.backlog, cardId), 'projection card visible in Backlog').toBeVisible();
    await checkpoint(page, info, '01-card-in-backlog');
    await rbdDrag(page, card, uiList(page, seeded.lists.ready));
    await checkpoint(page, info, '02-dragged-to-ready');

    // Engine picks it up: RUNNING with one running attempt while the barrier is closed.
    const running = await pollUntil(() => op.task(task.id), (t) => t.state === 'RUNNING',
      { timeoutMs: 60_000, message: `task ${task.id} should reach RUNNING after the Ready drag (HOLD→READY→LEASED→RUNNING)` });
    const web = await page.context().newPage();
    guardPage(web, consoleGuard, 'command-center');
    await webLogin(web, 'operator');
    await web.goto(taskPageUrl(seeded.projectId, task.id));
    await expect(web.getByTestId('task-state'), 'web shows RUNNING').toHaveAttribute('data-state', 'RUNNING');
    await expect(web.getByTestId('attempt-row'), 'exactly one attempt row').toHaveCount(1);
    await expect(web.getByTestId('attempt-row')).toHaveAttribute('data-state', 'running');
    await checkpoint(web, info, '03-web-running-barrier-closed');

    const attempts = await op.attempts(task.id);
    expect(attempts, 'API: exactly one attempt').toHaveLength(1);
    expect(attempts[0].state).toBe('running');
    expect(attempts[0].agent_id, 'attempt bound to the registered runner').toBe(agent.agentId);
    expect(dbCount('select count(*)::int as n from engine.attempts where task_id = $1', [task.id]), 'DB: exactly one attempt').toBe(1);
    expect(dbCount(`select count(*)::int as n from engine.leases l join engine.attempts a on a.id = l.attempt_id
      where a.task_id = $1 and l.released_at is null`, [task.id]), 'DB: exactly one active lease').toBe(1);
    expect(dbq<{ state: string }>('select state from engine.tasks where id = $1', [task.id])[0]?.state, 'DB task state').toBe('RUNNING');
    expect(running.version).toBeGreaterThan(task.version);
    await page.reload();
    await expect(uiCardIn(page, seeded.lists.running, cardId), 'Planka UI: card projected to Running').toBeVisible();

    // Release the barrier: dev stage finishes, task waits for review (never DONE in S1).
    fs.writeFileSync(barrier, 'open\n');
    const seen: string[] = [];
    const reviewed = await pollUntil(async () => { const t = await op.task(task.id); seen.push(t.state); return t; },
      (t) => t.state === 'REVIEW_QUEUED' || t.state === 'DONE',
      { timeoutMs: 90_000, message: `task ${task.id} should reach REVIEW_QUEUED after barrier release` });
    expect(reviewed.state, 'unaccepted work must not be DONE').toBe('REVIEW_QUEUED');
    expect(seen, 'task never observed DONE').not.toContain('DONE');

    const after = await op.attempts(task.id);
    expect(after, 'still exactly one attempt').toHaveLength(1);
    expect(after[0].state).toBe('succeeded');
    expect(after[0].exit_code).toBe(0);
    await pollUntil(async () => dbq<{ released_at: string | null }>(
      'select l.released_at from engine.leases l join engine.attempts a on a.id = l.attempt_id where a.task_id = $1', [task.id]),
    (rows) => rows.length === 1 && rows[0].released_at !== null,
    { timeoutMs: 30_000, message: 'DB: the single lease is released (released_at not null)' });
    expect(dbCount(`select count(*)::int as n from engine.attempts where task_id = $1 and state in ('leased','running')`, [task.id]),
      'DB: no active attempt').toBe(0);

    await pollUntil(() => pk.card(cardId), (c) => c.listId === seeded.lists.review,
      { timeoutMs: 30_000, message: 'Planka API: card projected to Review' });
    await page.reload();
    await expect(uiCardIn(page, seeded.lists.review, cardId), 'Planka UI: card in Review').toBeVisible();
    await expect(uiCardIn(page, seeded.lists.done, cardId), 'Planka UI: card not in Done').toHaveCount(0);
    await checkpoint(page, info, '04-planka-card-in-review');

    // Stable: stays REVIEW_QUEUED, never projected to Done.
    await observeFor(async () => ({ state: (await op.task(task.id)).state, listId: (await pk.card(cardId)).listId }),
      (v) => v.state === 'REVIEW_QUEUED' && v.listId === seeded.lists.review,
      { durationMs: 10_000, intervalMs: 2_000, message: 'task stays REVIEW_QUEUED / card stays in Review (never DONE)' });
    await web.reload();
    await expect(web.getByTestId('task-state')).toHaveAttribute('data-state', 'REVIEW_QUEUED');
    await expect(web.getByTestId('attempt-row')).toHaveCount(1);
    await expect(web.getByTestId('attempt-row')).toHaveAttribute('data-state', 'succeeded');
    await checkpoint(web, info, '05-web-review-queued');

    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'C1-001', project_id: seeded.projectId, task_id: task.id, card_id: cardId, agent_id: agent.agentId,
      attempt_id: after[0].id, states_seen: [...new Set(seen)], final_state: reviewed.state }, null, 2) });
  } finally {
    if (agent && runnerStarted) stopRunner(agent);
    if (agent) fs.rmSync(agent.tokenFile, { force: true });
  }
});
