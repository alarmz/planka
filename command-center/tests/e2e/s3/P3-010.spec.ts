// P3-010 注意事項去重 (FR-P3-010, owner W5, profile fake, mode ui). TDD RED until S3 lands (ADR-0012 §9).
// Given 同 fault 多次、兩個不同 faults
// When 查看 inbox、ack、修復並 resolve
// Then 同 fault 一筆；ack 不等於 resolved；可跳轉 evidence
import { request as pwRequest } from '@playwright/test';
import { test, expect, checkpoint } from '../support/fixtures';
import { brief, engineAdmin, engineLogin, engineUrl, pollUntil, s1Env, seedBoard, webLogin } from '../support/s1';
import { agentById, agentCommand, readyTask, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir } from '../support/s2';
import { grant } from '../support/s3';

type Att = { id: string; dedup_key: string; state: string; occurrences: number; links: Record<string, string> };

test('P3-010 | 注意事項去重', {
  annotation: [{ type: 'case_id', description: 'P3-010' }, { type: 'requirement_id', description: 'FR-P3-010' }],
}, async ({ page, request }, info) => {
  test.setTimeout(300_000);
  const label = `P3-010-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  grant('owner', seeded.projectId);
  engineAdmin('grant', '--username', s1Env().CC_OWNER_USERNAME, '--role', 'fleet_admin');
  const op = await engineLogin(request, 'operator');
  const ownerCtx = await pwRequest.newContext();
  const owner = await engineLogin(ownerCtx, 'owner');
  const dir = tmpDir('p3-010');
  const X = registerFleetAgent(dir, 'claude-ai01', [seeded.projectId]);
  const Y = registerFleetAgent(dir, 'codex-ai01', [seeded.projectId]);
  const keyX = `agent:${X.agentId}:auth_required`;
  const keyY = `agent:${Y.agentId}:auth_required`;
  const mine = async () => (await owner.ok<{ items: Att[] }>('/attentions')).items.filter((a) => [keyX, keyY].includes(a.dedup_key));
  const rowX = page.locator(`[data-testid=attention-row][data-dedup-key="${keyX}"]`);
  try {
    // Fault 1 on X.
    const t1 = await readyTask(op, seeded.projectId, `${label} t1`);
    startFleetRunner(X, 'auth');
    await pollUntil(() => op.task(t1.id), (t) => t.state === 'NEEDS_ATTENTION', { timeoutMs: 60_000, message: 't1 needs attention (auth)' });
    await webLogin(page, 'owner');
    await page.goto(`${engineUrl()}/`);
    await expect(rowX).toHaveCount(1, { timeout: 15_000 });
    await expect(rowX).toHaveAttribute('data-state', 'open');

    // Ack in the UI: acknowledged, NOT resolved; the agent stays isolated.
    await rowX.getByTestId('attention-ack').click();
    await expect(rowX).toHaveAttribute('data-state', 'acked');
    expect((await agentById(owner, X.agentId)).state, 'ack does not lift isolation').toBe('auth_required');
    await checkpoint(page, info, '01-acked-not-resolved');

    // Same fault again (credentials still bad): still ONE row, occurrence counted, back to open.
    const en = await agentCommand(owner, X.agentId, 'enable', 'retry after ack');
    expect(en.status, `enable: ${brief(en.body)}`).toBe(200);
    const t2 = await readyTask(op, seeded.projectId, `${label} t2`);
    await pollUntil(() => op.task(t2.id), (t) => t.state === 'NEEDS_ATTENTION', { timeoutMs: 60_000, message: 't2 needs attention (same fault)' });
    const afterRepeat = (await mine()).filter((a) => a.dedup_key === keyX);
    expect(afterRepeat, 'same fault key → one record').toHaveLength(1);
    expect(afterRepeat[0].occurrences).toBe(2);
    expect(afterRepeat[0].state, 'a new occurrence after ack re-opens it').toBe('open');

    // A different fault (Y) is its own record.
    const t3 = await readyTask(op, seeded.projectId, `${label} t3`);
    startFleetRunner(Y, 'auth');
    await pollUntil(() => op.task(t3.id), (t) => t.state === 'NEEDS_ATTENTION', { timeoutMs: 60_000, message: 't3 needs attention (Y)' });
    expect((await mine()).map((a) => a.dedup_key).sort()).toEqual([keyX, keyY].sort());
    await page.reload();
    await expect(rowX, 'one inbox row for the repeated fault').toHaveCount(1);
    await expect(rowX).toHaveAttribute('data-occurrences', '2');
    await checkpoint(page, info, '02-deduplicated-two-faults');

    // Jump to evidence: the link leads to the failing attempt of the task.
    await rowX.getByTestId('attention-link').first().click();
    await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]{36}/);
    await expect(page.locator('[data-testid=attempt-row][data-failure-class="auth_required"]').first()).toBeVisible();
    await checkpoint(page, info, '03-linked-attempt');

    // Resolve is refused while the condition holds; repair (good credentials + enable), then resolve.
    const xRow = (await mine()).find((a) => a.dedup_key === keyX)!;
    const early = await owner.post(`/attentions/${xRow.id}/resolve`, { reason: 'too early' });
    expect([early.status, (early.body as { code?: string }).code]).toEqual([409, 'condition_active']);
    stopFleetRunner(X);
    startFleetRunner(X, 'success');
    expect((await agentCommand(owner, X.agentId, 'enable', 'credentials renewed')).status).toBe(200);
    await page.goto(`${engineUrl()}/`);
    await rowX.getByTestId('attention-resolve').click();
    await expect(rowX).toHaveAttribute('data-state', 'resolved', { timeout: 15_000 });
    const final = await mine();
    expect(final.find((a) => a.dedup_key === keyX)!.state).toBe('resolved');
    expect(final.find((a) => a.dedup_key === keyY)!.state, 'the other fault is untouched').toBe('open');
    await checkpoint(page, info, '04-resolved');
    await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
      case_id: 'P3-010', attentions: final }, null, 2) });
  } finally {
    stopFleetRunner(X);
    stopFleetRunner(Y);
    await ownerCtx.dispose();
  }
});
