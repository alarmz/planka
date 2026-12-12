// P3-011 刪除 managed card (FR-P3-011, owner W4, profile fake, mode ui). TDD RED until S3 lands (ADR-0012 §10).
// Given 卡片有 active attempt
// When 嘗試刪除或模擬外部刪除事件
// Then 不得默默取消；顯示可追溯 attention/明確決策
import fs from 'node:fs';
import path from 'node:path';
import { request as pwRequest } from '@playwright/test';
import { test, expect, checkpoint } from '../support/fixtures';
import { dbq, engineLogin, engineUrl, observeFor, PlankaS1, pollUntil, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import { command, readyTask, registerFleetAgent, runnerStatus, startFleetRunner, stopFleetRunner, tmpDir } from '../support/s2';
import { grant } from '../support/s3';

test('P3-011 | 刪除 managed card', {
  annotation: [{ type: 'case_id', description: 'P3-011' }, { type: 'requirement_id', description: 'FR-P3-011' }],
}, async ({ page, request }, info) => {
  test.setTimeout(300_000);
  const label = `P3-011-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  grant('owner', seeded.projectId);
  const op = await engineLogin(request, 'operator');
  const ownerCtx = await pwRequest.newContext();
  const owner = await engineLogin(ownerCtx, 'owner');
  const pk = await PlankaS1.login(request);
  const dir = tmpDir('p3-011');
  const agent = registerFleetAgent(dir, 'claude-ai01', [seeded.projectId]);
  const barrier = path.join(dir, 'release');
  const key = (id: string) => `task:${id}:card_deleted`;
  const attentionOf = async (id: string) => (await owner.ok<{ items: { id: string; dedup_key: string; state: string; occurrences: number }[] }>('/attentions'))
    .items.find((a) => a.dedup_key === key(id));
  try {
    const t1 = await readyTask(op, seeded.projectId, `${label} 執行中`);
    startFleetRunner(agent, 'barrier', { barrier });
    const running = await pollUntil(() => op.task(t1.id), (t) => t.state === 'RUNNING' && !!t.planka_card_id, { timeoutMs: 60_000, message: 't1 RUNNING with a card' });
    const oldCard = String(running.planka_card_id);

    // External deletion of the card while the attempt runs (Planka emits its real webhook).
    await pk.req('DELETE', `/api/cards/${oldCard}`);
    const att = await pollUntil(() => attentionOf(t1.id), (a) => !!a, { timeoutMs: 30_000, message: 'card_deleted attention raised' });
    expect(att!.state).toBe('open');
    // Nothing silently canceled: task and attempt keep running, the provider is alive, no card resurrected on its own.
    const steady = await observeFor(() => op.task(t1.id), (t) => t.state === 'RUNNING', { durationMs: 15_000, intervalMs: 3_000,
      message: 'task keeps RUNNING after the card was deleted' });
    expect(steady.card_state).toBe('deleted');
    expect(runnerStatus(agent).provider_pids ?? [], 'provider still running').not.toHaveLength(0);
    expect((await pk.boardCards(seeded.boardId)).filter((c) => c.name.includes(label)), 'no silent re-creation').toHaveLength(0);
    // A repeated delete notification is the same attention (dedup), not a second one.
    expect((await owner.ok<{ items: { dedup_key: string }[] }>('/attentions')).items.filter((a) => a.dedup_key === key(t1.id))).toHaveLength(1);

    await webLogin(page, 'owner');
    await page.goto(taskPageUrl(seeded.projectId, t1.id));
    await expect(page.getByTestId('card-state')).toHaveAttribute('data-state', 'deleted');
    await expect(page.getByTestId('card-restore')).toBeVisible();
    await expect(page.getByTestId('task-cancel')).toBeVisible();
    await checkpoint(page, info, '01-deleted-card-decision');

    // Only the owner decides.
    expect((await command(op, t1.id, 'restore_card')).status, 'operator cannot decide').toBe(403);

    // Decision 1: restore the card. A new card appears, the attempt never stopped, the attention is resolved with the decision.
    await page.getByTestId('card-restore').click();
    const restored = await pollUntil(() => op.task(t1.id), (t) => t.card_state === 'ok' && !!t.planka_card_id && t.planka_card_id !== oldCard,
      { timeoutMs: 30_000, message: 'card restored as a new card' });
    expect((await pk.card(String(restored.planka_card_id))).listId, 'restored into the running list').toBe(seeded.lists.running);
    expect(restored.state).toBe('RUNNING');
    expect((await attentionOf(t1.id))!.state).toBe('resolved');
    const audit = dbq<{ action: string; result: string }>(`select action, result from engine.audit where object = $1 and action like 'card.%' order by at`, [`task:${t1.id}`]);
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(['card.deleted', 'card.restored']));
    expect(audit.find((a) => a.action === 'card.restored')!.result).toContain(oldCard);
    await checkpoint(page, info, '02-restored');

    // Decision 2: delete again, then the owner cancels explicitly: requested → confirmed, recorded as the decision.
    await pk.req('DELETE', `/api/cards/${restored.planka_card_id}`);
    await pollUntil(() => attentionOf(t1.id), (a) => a?.state === 'open', { timeoutMs: 30_000, message: 'card_deleted attention re-opened' });
    await page.reload();
    await page.getByTestId('task-cancel').click();
    await pollUntil(() => op.task(t1.id), (t) => t.state === 'CANCELED', { timeoutMs: 60_000, message: 'cancel confirmed by the runner' });
    expect((await attentionOf(t1.id))!.state).toBe('resolved');
    await expect(page.getByTestId('task-state')).toHaveAttribute('data-state', 'CANCELED', { timeout: 15_000 });
    await checkpoint(page, info, '03-canceled-by-decision');
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'P3-011', task: t1.id, old_card: oldCard, restored_card: restored.planka_card_id, audit }, null, 2) });
  } finally {
    if (!fs.existsSync(barrier)) fs.writeFileSync(barrier, 'go');
    stopFleetRunner(agent);
    await ownerCtx.dispose();
  }
});
