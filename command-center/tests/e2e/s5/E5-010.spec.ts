// E5-010 保留期及清理 (FR-E5-010, owner W7, profile fake, mode ui). ADR-0016 §8.
// Given 有過期一般 evidence、legal hold、待核准 run
// When 執行 retention cleanup
// Then 僅允許刪除者移除；歷史 expired 可見；hold/pending 保留
// Fixture runs: the oldest signed S0 runs of this host, reserved for this case (officialRuns() of other cases skips S0).
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, checkpoint } from '../support/fixtures';
import { dbq, draftTask, engineAdmin, engineLogin, engineUrl, ROOT, seedBoard, webLogin } from '../support/s1';
import { command } from '../support/s2';
import { importCatalog, importRun, officialRuns, verifiesClean } from '../support/s5';

test('E5-010 | 保留期及清理', {
  annotation: [{ type: 'case_id', description: 'E5-010' }, { type: 'requirement_id', description: 'FR-E5-010' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(240_000);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 410/, 'expired evidence answers 410 Gone (the case under test)');
  const s0 = officialRuns(/^S0$/).slice(0, 12).filter(verifiesClean);
  const expiring = s0.find((r) => r.manifest.artifacts.some((a) => a.type === 'video'));
  const others = s0.filter((r) => r !== expiring);
  expect(expiring && others.length >= 2, 'precondition: reserved S0 runs on this host (BLOCKED otherwise)').toBeTruthy();
  const [held, pending] = others;
  const seeded = await seedBoard(request, `E5-010-${Date.now()}`);
  importCatalog();
  const op = await engineLogin(request, 'operator');
  const t = await draftTask(op, seeded.projectId, 'E5-010 待核准的工作');
  expect((await command(op, t.id, 'submit')).status).toBe(200);
  expect((await op.task(t.id)).state).toBe('WAIT_APPROVAL');
  const expId = importRun(expiring!.dir, seeded.projectId);
  const holdId = importRun(held.dir, seeded.projectId);
  const pendId = String(engineAdmin('import-run', '--run-dir', pending.dir, '--project-id', seeded.projectId, '--task-id', t.id).run_id);
  engineAdmin('evidence-hold', '--run-id', holdId);

  // Far past every default retention (30/90/365 days): only the run with no hold and no pending work may go.
  const res = engineAdmin('retention-cleanup', '--now', '2031-01-01T00:00:00Z', '--project-id', seeded.projectId);
  const state = (run: string) => dbq<{ state: string; n: number }>('select state, count(*)::int as n from engine.evidence where run_id = $1 group by state', [run]);
  expect(state(expId).map((x) => x.state), 'expired run: all its evidence expired').toEqual(['expired']);
  expect(state(holdId).map((x) => x.state), 'legal hold kept').toEqual(['stored']);
  expect(state(pendId).map((x) => x.state), 'run of work awaiting approval kept').toEqual(['stored']);
  info.annotations.push({ type: 'cleanup', description: JSON.stringify(res) });
  // Every deletion is audited; blobs no stored evidence still needs are gone from the store.
  const exp = dbq<{ id: string; sha256: string }>("select id, sha256 from engine.evidence where run_id = $1", [expId]);
  const audited = dbq<{ n: number }>("select count(*)::int as n from engine.audit where action = 'evidence.expire' and object = any($1)", [exp.map((e) => `evidence:${e.id}`)]);
  expect(audited[0].n, 'one audit record per expired item').toBe(exp.length);
  for (const e of exp) {
    const still = dbq<{ n: number }>("select count(*)::int as n from engine.evidence where sha256 = $1 and state = 'stored'", [e.sha256])[0].n;
    if (!still) expect(fs.existsSync(path.join(ROOT, '.state', 'evidence-s1', e.sha256.slice(0, 2), e.sha256)), `blob ${e.sha256.slice(0, 12)} removed`).toBe(false);
  }

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/test-runs/${expId}`);
  await expect(page.locator(`[data-testid=run-row][data-run-id="${expId}"]`), 'the expired run stays in history').toBeVisible();
  await expect(page.locator(`[data-testid=run-row][data-run-id="${expId}"]`)).toHaveAttribute('data-status', expiring!.manifest.verdict);
  await expect(page.getByTestId('evidence-video'), 'expired media is not offered').toHaveCount(0);
  await expect(page.locator('[data-testid=evidence-file][data-state=expired]').first()).toContainText('已過保留期移除');
  const gone = await page.evaluate(async (id) => (await fetch(`/api/v1/evidence/${id}/content`, { credentials: 'same-origin' })).status, exp[0].id);
  expect(gone, 'expired content answers 410').toBe(410);
  await checkpoint(page, info, '01-expired-visible');
  for (const kept of [holdId, pendId]) {
    await page.goto(`${engineUrl()}/test-runs/${kept}`);
    await expect(page.locator('[data-testid=evidence-file][data-state=stored]').first()).toBeVisible();
    await expect(page.locator('[data-testid=evidence-file][data-state=expired]')).toHaveCount(0);
  }
  await checkpoint(page, info, '02-hold-and-pending-kept');
});
