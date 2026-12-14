// E5-003 缺證據與偽造阻擋 (FR-E5-003, owner W8, profile fake, mode ui). ADR-0016 §9; gate/verifier unchanged (SPEC §6.2).
// Given fixture 已通過 assertions 但缺 video 或 hash mismatch
// When 嘗試 gate/Done，填造 PASS metadata
// Then NO-GO 或 BLOCKED；UI 顯示缺件，agent 無權改 PASS
// Fixtures: test-owned copies (os tmp dir) of real signed S0 runs of this host, taken from the newest end of S0 (E5-010 uses
// the oldest). Nothing is re-signed: the copies keep the verifier's signature, so the importer can tell missing from forged.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test, expect, checkpoint } from '../support/fixtures';
import { engineAdmin, engineUrl, ROOT, seedBoard, webLogin } from '../support/s1';
import { registerFleetAgent } from '../support/s2';
import { importCatalog, officialRuns, verifiesClean, type FoundRun } from '../support/s5';

function copyRun(r: FoundRun, label: string): string {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), `e5-003-${label}-`)), r.manifest.run_id);
  fs.cpSync(r.dir, dir, { recursive: true, verbatimSymlinks: true });
  return dir;
}
const verifierErrors = (dir: string): string[] => JSON.parse(execFileSync(path.join(ROOT, '.venv', 'bin', 'python'), ['-c',
  'import json,sys;from pathlib import Path;sys.path.insert(0,"tools");from cc_evidence import cli,verify;'
  + 'print(json.dumps(verify.verify_run(Path(sys.argv[1]),cli.verifier_key())))', dir], { cwd: ROOT, encoding: 'utf8' }));

test('E5-003 | 缺證據與偽造阻擋', {
  annotation: [{ type: 'case_id', description: 'E5-003' }, { type: 'requirement_id', description: 'FR-E5-003' }],
}, async ({ page, request }, info) => {
  test.setTimeout(240_000);
  const s0 = officialRuns(/^S0$/).slice(-12).filter(verifiesClean);
  const withVideo = s0.filter((r) => r.manifest.results.some((x) => x.status === 'PASS'
    && r.manifest.artifacts.some((a) => a.case_id === x.case_id && a.type === 'video')));
  expect(withVideo.length >= 3, 'precondition: S0 UI runs with video on this host (BLOCKED otherwise)').toBe(true);
  const incompleteSrc = withVideo[withVideo.length - 1];
  // the forgery needs something to forge: a signed run with a non-PASS result (S1-S7; S0 stays with E5-010)
  const forgedSrc = officialRuns().filter((r) => r.manifest.results.some((x) => x.status !== 'PASS')).pop();
  expect(forgedSrc, 'precondition: a signed run with a non-PASS result exists (BLOCKED otherwise)').toBeTruthy();
  const seeded = await seedBoard(request, `E5-003-${Date.now()}`);
  importCatalog();

  // 1) Assertions passed but the video is gone and a screenshot was altered after signing.
  const inc = copyRun(incompleteSrc, 'incomplete');
  const passCase = incompleteSrc.manifest.results.find((x) => x.status === 'PASS'
    && incompleteSrc.manifest.artifacts.some((a) => a.case_id === x.case_id && a.type === 'video'))!.case_id;
  const video = incompleteSrc.manifest.artifacts.find((a) => a.case_id === passCase && a.type === 'video')!;
  const shot = incompleteSrc.manifest.artifacts.find((a) => a.case_id === passCase && a.type === 'final_screenshot')!;
  fs.rmSync(path.join(inc, video.relpath));
  fs.appendFileSync(path.join(inc, shot.relpath), Buffer.from('altered'));
  const errs = verifierErrors(inc);
  expect(errs.length, `the unchanged verifier finds the gap (gate: evidence fail -> NO-GO): ${JSON.stringify(errs).slice(0, 300)}`).toBeGreaterThan(0);
  const runId = String(engineAdmin('import-run', '--run-dir', inc, '--project-id', seeded.projectId).run_id);

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/test-runs/${runId}`);
  await expect(page.locator(`[data-testid=run-row][data-run-id="${runId}"]`)).toHaveAttribute('data-status', 'EVIDENCE_INCOMPLETE');
  await expect(page.getByTestId('run-evidence')).toHaveAttribute('data-status', 'EVIDENCE_INCOMPLETE');
  await expect(page.locator(`[data-testid=missing-case][data-case-id="${passCase}"]`)).toHaveAttribute('data-missing', /video/);
  await expect(page.locator(`[data-testid=evidence-problem][data-artifact-id="${video.id}"]`)).toHaveAttribute('data-problem', 'missing');
  await expect(page.locator(`[data-testid=evidence-problem][data-artifact-id="${shot.id}"]`)).toHaveAttribute('data-problem', 'hash_mismatch');
  await checkpoint(page, info, '01-evidence-incomplete');
  await page.goto(`${engineUrl()}/tests/cases/${passCase}`);
  await expect(page.locator(`[data-testid=case-run][data-run-id="${runId}"]`), 'shown as EVIDENCE_INCOMPLETE, never PASS')
    .toHaveAttribute('data-status', 'EVIDENCE_INCOMPLETE');
  await checkpoint(page, info, '02-case-not-pass');

  // 2) PASS metadata filled in by hand (no verifier key): refused, never indexed.
  const forged = copyRun(forgedSrc!, 'forged');
  const mf = JSON.parse(fs.readFileSync(path.join(forged, 'manifest.json'), 'utf8'));
  for (const r of mf.results) r.status = 'PASS';
  mf.verdict = 'PASS';
  expect(JSON.stringify(mf.results), 'the forgery really changes a result').not.toBe(JSON.stringify(forgedSrc!.manifest.results));
  fs.writeFileSync(path.join(forged, 'manifest.json'), JSON.stringify(mf, null, 2));
  expect(() => engineAdmin('import-run', '--run-dir', forged, '--project-id', seeded.projectId), 'forged PASS refused').toThrow(/signature/);
  expect(verifierErrors(forged).some((e) => e.includes('signature')), 'the gate sees the forgery').toBe(true);

  // 3) An agent has no way to write a result: the runner identity cannot reach the results API, and no write route exists.
  const agent = registerFleetAgent(fs.mkdtempSync(path.join(os.tmpdir(), 'e5-003-agent-')), 'claude-ai01', [seeded.projectId]);
  const bearer = { Authorization: `Bearer ${fs.readFileSync(agent.tokenFile, 'utf8').trim()}` };
  const r1 = await request.post(`${engineUrl()}/api/v1/test-runs`, { headers: { ...bearer, 'Idempotency-Key': `t-${Date.now()}` },
    data: { case_ids: [passCase], commit_sha: incompleteSrc.manifest.commit_sha, env: 'fake' }, failOnStatusCode: false });
  expect(r1.status(), 'runner token cannot request runs').toBe(401);
  for (const method of ['PUT', 'PATCH', 'POST']) {
    const r = await request.fetch(`${engineUrl()}/api/v1/test-runs/${runId}`, { method, headers: bearer, data: { status: 'PASS' }, failOnStatusCode: false });
    expect([401, 404, 405], `${method} on a run`).toContain(r.status());
  }
  await page.goto(`${engineUrl()}/test-runs/${runId}`);
  await expect(page.locator(`[data-testid=run-row][data-run-id="${runId}"]`)).toHaveAttribute('data-status', 'EVIDENCE_INCOMPLETE');
  await checkpoint(page, info, '03-still-incomplete');
});
