// P3-007 SSE 斷線續接 (FR-P3-007, owner W5, profile fake, mode ui). TDD RED until S3 lands (ADR-0012 §7).
// Given 已有 active task 及 dashboard
// When 斷 SSE、改狀態、重連、測試過期 cursor
// Then 補事件或重新 snapshot，不倒退、不重複
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, pollUntil, seedBoard, webLogin } from '../support/s1';
import { command, heldTask, readyTask, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir } from '../support/s2';
import { dbStateCounts, eventsHorizonAdvance, sseCollect } from '../support/s3';

test('P3-007 | SSE 斷線續接', {
  annotation: [{ type: 'case_id', description: 'P3-007' }, { type: 'requirement_id', description: 'FR-P3-007' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(240_000);
  // SPEC §9.3: the case cuts the browser network on purpose (setOffline) while the UI polls and streams.
  consoleGuard.allow(/Failed to load resource: net::ERR_INTERNET_DISCONNECTED$/, 'requests in flight while the test holds the browser offline');
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 410 \(Gone\)$/,
    'step 4: the expired cursor is answered 410 cursor_expired (UI reconnect and the in-page check; the case under test)');
  const label = `P3-007-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const dir = tmpDir('p3-007');
  const agent = registerFleetAgent(dir, 'claude-ai01', [seeded.projectId]);
  const barrier = path.join(dir, 'release');
  const active = await readyTask(op, seeded.projectId, `${label} 執行中`);
  const held = [await heldTask(op, seeded.projectId, `${label} h1`), await heldTask(op, seeded.projectId, `${label} h2`),
    await heldTask(op, seeded.projectId, `${label} h3`)];
  const row = page.locator(`[data-testid=dashboard-project][data-project-id="${seeded.projectId}"]`);
  const count = (s: string) => page.locator(`[data-testid=state-count][data-project-id="${seeded.projectId}"][data-state="${s}"]`);
  const sse = page.getByTestId('sse-state');
  const eventIds = async () => page.getByTestId('event-row').evaluateAll((els) =>
    els.map((e) => ({ id: e.getAttribute('data-event-id')!, seq: Number(e.getAttribute('data-seq')) })));
  try {
    startFleetRunner(agent, 'barrier', { barrier });
    await pollUntil(() => op.task(active.id), (t) => t.state === 'RUNNING', { timeoutMs: 60_000, message: 'active task RUNNING' });
    await webLogin(page, 'operator');
    await page.goto(`${engineUrl()}/`);
    await expect(sse).toHaveAttribute('data-state', 'live', { timeout: 15_000 });
    await expect(row).toBeVisible();
    await expect(count('RUNNING')).toHaveAttribute('data-count', '1');
    await checkpoint(page, info, '01-live');

    // Live updates arrive without reload.
    expect((await command(op, held[0].id, 'ready')).status).toBe(200);
    await expect(count('READY')).toHaveAttribute('data-count', '1', { timeout: 10_000 });
    const seqLive = Number(await sse.getAttribute('data-seq'));

    // Cut the stream; change state while disconnected; reconnect → the missed events are replayed, once each.
    await page.context().setOffline(true);
    await expect(sse, 'UI notices the cut').toHaveAttribute('data-state', 'reconnecting', { timeout: 20_000 });
    expect((await command(op, held[1].id, 'ready')).status).toBe(200);
    expect((await command(op, held[2].id, 'cancel')).status).toBe(200);
    fs.writeFileSync(barrier, 'go'); // the active task finishes while we are offline
    await pollUntil(() => op.task(active.id), (t) => t.state === 'REVIEW_QUEUED', { timeoutMs: 60_000, message: 'active task finished offline' });
    await checkpoint(page, info, '02-offline');
    await page.context().setOffline(false);
    await expect(sse).toHaveAttribute('data-state', 'live', { timeout: 30_000 });
    for (const [s, n] of Object.entries(dbStateCounts(seeded.projectId))) {
      await expect(count(s), `${s} after replay equals the DB`).toHaveAttribute('data-count', String(n), { timeout: 15_000 });
    }
    const evs = await eventIds();
    expect(new Set(evs.map((e) => e.id)).size, 'no event applied twice').toBe(evs.length);
    expect(evs.map((e) => e.seq), 'seq strictly increasing (no regression)').toEqual([...evs.map((e) => e.seq)].sort((a, b) => a - b));
    expect(evs.some((e) => e.seq > seqLive), 'missed events were replayed, not skipped').toBe(true);
    await checkpoint(page, info, '03-replayed');

    // Expired cursor: the server answers 410; the UI re-reads the snapshot and continues; no regression.
    const oldSeq = Number(await sse.getAttribute('data-seq'));
    await page.context().setOffline(true);
    await expect(sse).toHaveAttribute('data-state', 'reconnecting', { timeout: 20_000 });
    // A state change while offline. (held[0] was released earlier and the runner may already have taken it, so a hold on it
    // is not always a legal transition; a new approved task always produces fresh events.)
    const offlineTask = await heldTask(op, seeded.projectId, `${label} 離線新增`);
    expect(offlineTask.state).toBe('HOLD');
    eventsHorizonAdvance();
    await page.context().setOffline(false);
    await expect(sse, 'expired cursor → fresh snapshot').toHaveAttribute('data-state', /resync|live/, { timeout: 30_000 });
    await expect(sse).toHaveAttribute('data-state', 'live', { timeout: 30_000 });
    for (const [s, n] of Object.entries(dbStateCounts(seeded.projectId))) {
      await expect(count(s)).toHaveAttribute('data-count', String(n), { timeout: 15_000 });
    }
    expect(Number(await sse.getAttribute('data-seq')), 'cursor never goes backwards').toBeGreaterThanOrEqual(oldSeq);
    const expired = await sseCollect(page, `?cursor=${Math.max(1, oldSeq - 1)}`, 2_000);
    expect(expired.status, 'old cursor is 410 cursor_expired').toBe(410);
    const evs2 = await eventIds();
    expect(new Set(evs2.map((e) => e.id)).size).toBe(evs2.length);
    await checkpoint(page, info, '04-resynced');
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'P3-007', seq_live: seqLive, seq_before_expiry: oldSeq, events_seen: evs2.length }, null, 2) });
  } finally {
    await page.context().setOffline(false);
    if (!fs.existsSync(barrier)) fs.writeFileSync(barrier, 'go');
    stopFleetRunner(agent);
  }
});
