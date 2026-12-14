// E5-006 RED/GREEN/fix 追溯 (FR-E5-006, owner W7, profile fake, mode ui). ADR-0016 §4.
// Given 已知 fixture 缺陷
// When 錄失敗→加 regression→修正→重跑
// Then 舊紅燈保留、可連到新 SHA 綠燈及證據
// The defect is a real one of this project's own history: a case that FAILed on one commit and PASSed after the fix on a
// later commit (both signed official runs of this host).
import { execFileSync } from 'node:child_process';
import { test, expect, checkpoint } from '../support/fixtures';
import { engineUrl, ROOT, seedBoard, webLogin } from '../support/s1';
import { failThenPass, importCatalog, importRun } from '../support/s5';

test('E5-006 | RED/GREEN/fix 追溯', {
  annotation: [{ type: 'case_id', description: 'E5-006' }, { type: 'requirement_id', description: 'FR-E5-006' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const fx = failThenPass();
  expect(fx, 'precondition: a recorded failure and a later green run of the same case (BLOCKED otherwise)').not.toBeNull();
  const { caseId, fail, pass } = fx!;
  // The fix is in Git between the red and the green commit (the regression test and the fix are reachable history).
  const between = execFileSync('git', ['-C', ROOT, 'rev-list', '--count', `${fail.manifest.commit_sha}..${pass.manifest.commit_sha}`], { encoding: 'utf8' }).trim();
  expect(Number(between), 'the green commit descends from the red one through at least one fix commit').toBeGreaterThan(0);
  const seeded = await seedBoard(request, `E5-006-${Date.now()}`);
  importCatalog();
  const redId = importRun(fail.dir, seeded.projectId);
  const greenId = importRun(pass.dir, seeded.projectId);

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/tests/cases/${caseId}`);
  const red = page.locator(`[data-testid=case-run][data-run-id="${redId}"]`);
  const green = page.locator(`[data-testid=case-run][data-run-id="${greenId}"]`);
  await expect(red).toHaveAttribute('data-status', 'FAIL');
  await expect(red).toHaveAttribute('data-commit-sha', fail.manifest.commit_sha);
  await expect(green).toHaveAttribute('data-status', 'PASS');
  await expect(green).toHaveAttribute('data-commit-sha', pass.manifest.commit_sha);
  await checkpoint(page, info, '01-red-and-green');
  // The red run keeps its own failure evidence; the green run links to its evidence on the new SHA.
  for (const [id, run] of [[redId, fail], [greenId, pass]] as const) {
    await page.locator(`[data-testid=case-run][data-run-id="${id}"]`).getByRole('link').click();
    await expect(page.locator(`[data-testid=run-row][data-run-id="${id}"]`)).toHaveAttribute('data-commit-sha', run.manifest.commit_sha);
    const v = run.manifest.artifacts.find((a) => a.case_id === caseId && a.type === 'video')!;
    await expect(page.locator(`[data-testid=evidence-case][data-case-id="${caseId}"] [data-testid=evidence-video][data-sha256="${v.sha256}"]`)).toBeVisible();
    const ar = run.manifest.artifacts.find((a) => a.case_id === caseId && a.type === 'assertion_result');
    if (ar) await expect(page.locator(`[data-testid=evidence-case][data-case-id="${caseId}"] [data-testid=evidence-file][data-type=assertion_result]`).first()).toBeVisible();
    await checkpoint(page, info, `02-${id === redId ? 'red' : 'green'}-evidence`);
    await page.goBack();
  }
  // Re-running the green does not rewrite the red: it is still FAIL on its commit.
  await page.reload();
  await expect(red).toHaveAttribute('data-status', 'FAIL');
});
