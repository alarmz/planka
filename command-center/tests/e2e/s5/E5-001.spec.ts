// E5-001 測試目錄及追溯 (FR-E5-001, owner W7, profile fake, mode ui). ADR-0016 §1/§4.
// Given 已登錄 case/requirement 與多個 runs
// When 依 stage/requirement/commit 篩選、點開 case
// Then 完整歷史、未覆蓋需求可見、正確關聯
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { catalogCases, failThenPass, importCatalog, importRun } from '../support/s5';

test('E5-001 | 測試目錄及追溯', {
  annotation: [{ type: 'case_id', description: 'E5-001' }, { type: 'requirement_id', description: 'FR-E5-001' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const fx = failThenPass();
  expect(fx, 'precondition: this host has a signed run where a case FAILed and a later one where it PASSed (BLOCKED otherwise)').not.toBeNull();
  const { caseId, fail, pass } = fx!;
  const seeded = await seedBoard(request, `E5-001-${Date.now()}`);
  const cat = importCatalog();
  expect(Number(cat.cases), 'every catalog case imported').toBe(catalogCases().length);
  const failId = importRun(fail.dir, seeded.projectId);
  const passId = importRun(pass.dir, seeded.projectId);
  const op = await engineLogin(request, 'operator');
  const api = await op.ok<{ items: { case_id: string; status: string; requirement_id: string; stage: string;
    last: { status: string; commit_sha: string } | null }[]; uncovered_requirements: string[] }>('/test-catalog');
  const planned = api.items.find((c) => c.status === 'PLANNED');
  expect(planned, 'the catalog shows cases not built yet as PLANNED').toBeTruthy();
  const target = api.items.find((c) => c.case_id === caseId)!;

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/tests`);
  const rows = page.getByTestId('case-row');
  await expect(rows).toHaveCount(catalogCases().length);
  await expect(page.locator(`[data-testid=case-row][data-case-id="${planned!.case_id}"]`)).toHaveAttribute('data-catalog-status', 'PLANNED');
  await expect(page.locator(`[data-testid=uncovered][data-requirement="${planned!.requirement_id}"]`), 'uncovered requirement visible').toBeVisible();
  await checkpoint(page, info, '01-catalog');

  // Filter by stage: only that stage's cases remain.
  await page.getByTestId('filter-stage').selectOption(target.stage);
  const n = catalogCases().filter((c) => c.stage === target.stage).length;
  await expect(rows).toHaveCount(n);
  for (const s of await rows.evaluateAll((els) => els.map((e) => e.getAttribute('data-case-id')!))) {
    expect(catalogCases().find((c) => c.case_id === s)?.stage).toBe(target.stage);
  }
  // Filter by requirement: exactly the case of that requirement.
  await page.getByTestId('filter-requirement').fill(target.requirement_id);
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAttribute('data-case-id', caseId);
  // Filter by commit: matches the commit of the case's latest visible result (and not the older FAIL commit).
  expect(target.last, 'the case has a visible latest result').not.toBeNull();
  await page.getByTestId('filter-commit').fill(target.last!.commit_sha.slice(0, 10));
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAttribute('data-last-status', target.last!.status);
  if (target.last!.commit_sha !== fail.manifest.commit_sha) {
    await page.getByTestId('filter-commit').fill(fail.manifest.commit_sha.slice(0, 10));
    await expect(rows, 'an older commit is not this case\'s latest result').toHaveCount(0);
  }
  await page.getByTestId('filter-commit').fill('');
  await checkpoint(page, info, '02-filtered');

  // Open the case: full history in time order, FAIL kept next to the later PASS, each linked to its run and commit.
  await rows.first().getByRole('link', { name: caseId }).click();
  await expect(page.getByTestId('case-page')).toHaveAttribute('data-case-id', caseId);
  const hist = page.getByTestId('case-run');
  const failRow = page.locator(`[data-testid=case-run][data-run-id="${failId}"]`);
  const passRow = page.locator(`[data-testid=case-run][data-run-id="${passId}"]`);
  await expect(failRow).toHaveAttribute('data-status', 'FAIL');
  await expect(failRow).toHaveAttribute('data-commit-sha', fail.manifest.commit_sha);
  await expect(passRow).toHaveAttribute('data-status', 'PASS');
  await expect(passRow).toHaveAttribute('data-commit-sha', pass.manifest.commit_sha);
  const order = await hist.evaluateAll((els) => els.map((e) => e.getAttribute('data-run-id')));
  expect(order.indexOf(failId), 'history in time order: the FAIL comes before the fix').toBeLessThan(order.indexOf(passId));
  await checkpoint(page, info, '03-case-history');
  await failRow.getByRole('link').click();
  await expect(page).toHaveURL(new RegExp(`/test-runs/${failId}$`));
  await expect(page.locator(`[data-testid=run-row][data-run-id="${failId}"]`)).toHaveAttribute('data-commit-sha', fail.manifest.commit_sha);
  await checkpoint(page, info, '04-run-linked');
});
