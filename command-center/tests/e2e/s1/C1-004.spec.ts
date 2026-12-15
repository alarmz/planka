// C1-004 同步中斷與對帳 (FR-C1-004, owner W4, profile fake, mode ui). TDD RED until S1 lands.
// Given Engine 與 Planka 已同步
// When 停 Engine，操作原生卡，再恢復並 reconcile
// Then 原生可用、顯示過期，managed projection 補齊且無 echo
import { test, expect, checkpoint, rbdDrag } from '../support/fixtures';
import {
  approvedTask, boardUrl, engineCtl, engineLogin, guardPage, observeFor, plankaUiLogin, PlankaS1, pollUntil,
  projectedList, seedBoard, taskPageUrl, uiCard, uiCardIn, uiList, webLogin,
} from '../support/s1';

test('C1-004 | 同步中斷與對帳', {
  annotation: [{ type: 'case_id', description: 'C1-004' }, { type: 'requirement_id', description: 'FR-C1-004' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(420_000);
  consoleGuard.allow(/Failed to load resource: net::ERR_(CONNECTION_(REFUSED|RESET|CLOSED)|SOCKET_NOT_CONNECTED)/,
    'Command Center web polls/streams the Engine while engineCtl stop has it down (the interruption under test); ' +
    'SOCKET_NOT_CONNECTED is what Chromium reports once docker has removed the stopped container\'s port binding');
  consoleGuard.allow(/net::ERR_(CONNECTION_REFUSED|CONNECTION_RESET|EMPTY_RESPONSE|INCOMPLETE_CHUNKED_ENCODING)/,
    'Engine event stream (SSE) drops when the Engine container stops');
  const label = `C1-004-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const pk = await PlankaS1.login(request);
  const admin = await pk.me();
  const task = await approvedTask(op, seeded.projectId, `${label} 任務`);
  const cardId = task.planka_card_id!;

  // Synced: web live, card projected.
  await webLogin(page, 'operator');
  await page.goto(taskPageUrl(seeded.projectId, task.id));
  const sync = page.getByTestId('sync-status');
  await expect(sync, 'web sync-status live while synced').toHaveAttribute('data-state', 'live');
  const board = await page.context().newPage();
  guardPage(board, consoleGuard, 'planka');
  await plankaUiLogin(board);
  await board.goto(boardUrl(seeded.boardId));
  await expect(uiCardIn(board, seeded.lists.backlog, cardId), 'managed card in Backlog').toBeVisible();
  await checkpoint(page, info, '01-web-live');
  await checkpoint(board, info, '02-planka-synced');

  let engineStopped = false;
  try {
    engineCtl('stop');
    engineStopped = true;
    expect(engineCtl('status').engine, 'engine-ctl status reports down').toBe('down');

    // Web must flag staleness (not a fake live state) within 30 s and keep doing so while the Engine is down.
    await expect(sync, 'web shows stale/offline within 30s of Engine stop').toHaveAttribute('data-state', /^(stale|offline)$/, { timeout: 30_000 });
    await observeFor(() => sync.getAttribute('data-state'), (s) => s === 'stale' || s === 'offline',
      { durationMs: 5_000, intervalMs: 1_000, message: 'web must not return to live while the Engine is down' });
    await checkpoint(page, info, '03-web-stale');

    // Planka stays fully usable: rename + move the managed card, create + move an unmanaged card.
    const renamed = `${label} 任務（離線改名）`;
    await board.bringToFront();
    await uiCard(board, cardId).click();
    const modal = board.locator('.ui.modal');
    await expect(modal).toBeVisible();
    const nameField = modal.locator('textarea').first();
    await nameField.fill(renamed);
    await nameField.press('Enter');
    await board.keyboard.press('Escape');
    await expect(modal).toBeHidden();
    await expect(uiCard(board, cardId)).toContainText(renamed);
    await rbdDrag(board, uiCard(board, cardId), uiList(board, seeded.lists.running));
    await expect(uiCardIn(board, seeded.lists.running, cardId), 'native drag works while Engine down').toBeVisible();

    const unmanagedName = `${label} 一般卡片`;
    await uiList(board, seeded.lists.backlog).getByRole('button', { name: /添加卡片/ }).click();
    await board.getByPlaceholder('輸入卡片標題...').fill(unmanagedName);
    await board.getByPlaceholder('輸入卡片標題...').press('Enter');
    await board.keyboard.press('Escape');
    const unmanagedUi = board.locator('[data-rbd-drag-handle-draggable-id^="card:"]').filter({ hasText: unmanagedName });
    await expect(unmanagedUi).toHaveCount(1);
    await rbdDrag(board, unmanagedUi, uiList(board, seeded.lists.review));
    await expect(uiList(board, seeded.lists.review).getByText(unmanagedName)).toBeVisible();
    await checkpoint(board, info, '04-planka-native-ops-while-engine-down');

    const persisted = await pk.card(cardId);
    expect(persisted.name, 'Planka persisted the rename').toBe(renamed);
    expect(persisted.listId).toBe(seeded.lists.running);
    const unmanaged = (await pk.boardCards(seeded.boardId)).filter((c) => c.name === unmanagedName);
    expect(unmanaged, 'Planka persisted the unmanaged card').toHaveLength(1);
    expect(unmanaged[0].listId).toBe(seeded.lists.review);
    const editsDoneAt = Date.now();

    engineCtl('start');
    engineStopped = false;
    expect(engineCtl('status').engine).toBe('up');

    // Reconcile: sync live again, recent reconcile timestamp.
    await expect(sync, 'web sync-status back to live after reconcile').toHaveAttribute('data-state', 'live', { timeout: 90_000 });
    const status = await pollUntil(() => op.ok<{ state: string; last_reconciled_at: string | null }>('/sync/status'),
      (s) => s.state === 'live' && !!s.last_reconciled_at && Date.parse(s.last_reconciled_at) >= editsDoneAt - 2_000,
      { timeoutMs: 60_000, message: 'GET /sync/status live with last_reconciled_at after the offline edits' });

    // Managed projection restored to the list implied by engine state; mapping intact; no duplicate cards.
    const t = await op.task(task.id);
    expect(t.state, 'offline Planka edits issue no commands (HOLD unchanged)').toBe('HOLD');
    expect(t.planka_card_id, 'task ↔ card mapping intact').toBe(cardId);
    await pollUntil(() => pk.card(cardId), (c) => c.listId === seeded.lists[projectedList(t.state)],
      { timeoutMs: 60_000, message: `managed card re-projected to ${projectedList(t.state)} after reconcile` });
    const cards = await pk.boardCards(seeded.boardId);
    expect(cards, 'no duplicate projection card created by reconcile').toHaveLength(2);
    expect(cards.find((c) => c.name === unmanagedName)?.listId, 'unmanaged card untouched by reconcile').toBe(seeded.lists.review);
    await board.reload();
    await expect(uiCardIn(board, seeded.lists.backlog, cardId), 'Planka UI shows re-projected managed card').toBeVisible();
    await expect(uiList(board, seeded.lists.review).getByText(unmanagedName)).toBeVisible();
    await checkpoint(board, info, '05-planka-after-reconcile');
    await checkpoint(page, info, '06-web-live-again');

    // No echo: over 20 s the engine's own writes do not loop back into new updates or task versions.
    const foreign = async () => (await pk.actions(cardId)).filter((a) => a.userId !== admin.id).length;
    const base = { actions: await foreign(), version: (await op.task(task.id)).version };
    const end = await observeFor(async () => ({ actions: await foreign(), version: (await op.task(task.id)).version }),
      (v) => v.actions - base.actions <= 2 && v.version === base.version,
      { durationMs: 20_000, intervalMs: 2_000, message: 'no echo loop: ≤2 service-user card actions and stable task version' });

    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'C1-004', task_id: task.id, card_id: cardId, sync: status, echo_window: { base, end } }, null, 2) });
  } finally {
    if (engineStopped) engineCtl('start');
  }
});
