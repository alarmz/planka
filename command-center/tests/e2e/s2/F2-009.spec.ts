// F2-009 認證失效 (FR-F2-009, owner W3, profile fake, mode ui). TDD RED until S2 lands (ADR-0011 §4, §7).
// Given fixture 回 auth_required
// When 派工並等待結果，管理者確認
// Then 隔離身份、提醒，不盲重試、不讀 token
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { test, expect, checkpoint } from '../support/fixtures';
import { dbq, engineLogin, engineUrl, observeFor, pollUntil, ROOT, seedBoard, webLogin } from '../support/s1';
import {
  agentById, attemptsOf, attentions, grantFleetAdmin, readyTask, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir,
} from '../support/s2';

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((d) => d.isFile()).map((d) => path.join(d.parentPath ?? (d as unknown as { path: string }).path, d.name));
}

test('F2-009 | 認證失效', {
  annotation: [{ type: 'case_id', description: 'F2-009' }, { type: 'requirement_id', description: 'FR-F2-009' }],
}, async ({ page, request }, info) => {
  test.setTimeout(300_000);
  const label = `F2-009-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  grantFleetAdmin();
  const op = await engineLogin(request, 'operator');
  const dir = tmpDir('f2-009');
  // A synthetic credential the fixture prints in its auth error; it must never be stored or shown anywhere.
  const canary = `sk-ant-api03-CANARY${randomBytes(12).toString('hex')}`;
  const W = registerFleetAgent(dir, 'claude-mis', [seeded.projectId]);
  const t1 = await readyTask(op, seeded.projectId, `${label} 認證失效`);

  try {
    startFleetRunner(W, 'auth', { fakeEnv: { CC_FAKE_CANARY: canary } });
    const failed = await pollUntil(() => op.task(t1.id), (t) => t.state === 'NEEDS_ATTENTION',
      { timeoutMs: 60_000, message: 'auth failure → NEEDS_ATTENTION' });
    expect(attemptsOf(t1.id).map((a) => [a.state, a.failure_class])).toEqual([['failed', 'auth_required']]);
    await pollUntil(() => agentById(op, W.agentId), (a) => a.state === 'auth_required',
      { timeoutMs: 15_000, message: 'identity isolated as auth_required' });
    const open = await pollUntil(() => attentions(op), (xs) => xs.some((x) => x.dedup_key === `agent:${W.agentId}:auth_required` && x.state === 'open'),
      { timeoutMs: 15_000, message: 'administrator alerted (open attention)' });

    // No blind retry: neither the failed task nor a fresh READY task goes to the isolated identity.
    const t2 = await readyTask(op, seeded.projectId, `${label} 後續任務`);
    await observeFor(async () => [attemptsOf(t1.id).length, attemptsOf(t2.id).length], ([a, b]) => a === 1 && b === 0,
      { durationMs: 15_000, intervalMs: 2_000, message: 'no retry and no new work for an auth_required identity' });
    expect((await op.task(t2.id)).wait_reason).toBe('no_idle_agent');

    // Administrator confirms in the UI; acknowledging is not re-enabling.
    await webLogin(page, 'operator');
    await page.goto(`${engineUrl()}/agents`);
    const row = page.locator(`[data-testid="agent-row"][data-agent-id="${W.agentId}"]`);
    await expect(row).toHaveAttribute('data-state', 'auth_required');
    const att = page.locator(`[data-testid="attention-row"][data-dedup-key="agent:${W.agentId}:auth_required"]`);
    await expect(att).toHaveAttribute('data-state', 'open');
    await checkpoint(page, info, '01-auth-required-alerted');
    await att.getByTestId('attention-ack').click();
    await expect(att).toHaveAttribute('data-state', 'acked');
    expect((await agentById(op, W.agentId)).state, 'still isolated after the acknowledgement').toBe('auth_required');
    await expect(page.locator('body'), 'credential never rendered').not.toContainText(canary);
    await checkpoint(page, info, '02-acked-still-isolated');

    // Never read/kept: canary absent from events, API answers, runner logs/raw files.
    const evText = JSON.stringify(dbq('select kind, data from engine.attempt_events where attempt_id = $1', [attemptsOf(t1.id)[0].id]));
    expect(evText.includes(canary), 'canary not stored in events').toBe(false);
    const api = JSON.stringify([await op.ok(`/tasks/${t1.id}/attempts`), await op.ok('/attentions'), await op.ok('/agents')]);
    expect(api.includes(canary), 'canary not served by the API').toBe(false);
    const leaked = filesUnder(path.join(ROOT, '.state', 'runners')).filter((f) => fs.readFileSync(f, 'latin1').includes(canary));
    expect(leaked, 'canary not in runner logs or raw provider logs').toEqual([]);
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'F2-009', task_id: t1.id, final: failed.state, agent: W.agentId,
      attention: open.find((x) => x.dedup_key.endsWith(':auth_required'))?.id }, null, 2) });
  } finally {
    stopFleetRunner(W);
  }
});
