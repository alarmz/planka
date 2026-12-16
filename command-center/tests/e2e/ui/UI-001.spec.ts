// UI-001 測試執行頁：案例很多時表格不超出版面 (USER-GUIDE 已知限制; extension case, not in the frozen catalog: dev regression).
// Given 一個含很多案例的真實簽章 run（S5 e2e 全套）
// When 開測試執行頁
// Then 案例清單換行；表格與頁面都不出現水平溢出
import { test, expect, checkpoint } from '../support/fixtures';
import { engineUrl, seedBoard, webLogin } from '../support/s1';
import { importCatalog, importRun, officialRuns, verifiesClean } from '../support/s5';

test('UI-001 | 測試執行頁：案例很多時表格不超出版面', {
  annotation: [{ type: 'case_id', description: 'UI-001' }, { type: 'requirement_id', description: 'USER-GUIDE' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const run = officialRuns().filter((r) => r.manifest.results.length >= 20).reverse().find(verifiesClean);
  expect(run, 'precondition: a signed run with at least 20 cases (BLOCKED otherwise)').toBeTruthy();
  const seeded = await seedBoard(request, `UI-001-${Date.now()}`);
  importCatalog();
  const runId = importRun(run!.dir, seeded.projectId);

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/test-runs/${runId}`);
  const table = page.getByTestId('run-table');
  await expect(table.getByTestId('run-row')).toBeVisible();
  const m = await table.evaluate((t) => {
    const cell = t.querySelector('[data-testid="run-cases"]') as HTMLElement;
    const host = t.parentElement as HTMLElement;
    return { table: t.getBoundingClientRect().right, host: host.getBoundingClientRect().right,
      cell: cell.getBoundingClientRect().right,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  });
  await checkpoint(page, info, '01-run-page');
  expect(m.table, 'the run table stays inside its section').toBeLessThanOrEqual(m.host + 1);
  expect(m.cell, 'the case list stays inside the table').toBeLessThanOrEqual(m.table + 1);
  expect(m.pageOverflow, 'no horizontal page scroll').toBeLessThanOrEqual(0);
  await expect(table.getByTestId('run-cases')).toContainText(run!.manifest.results.at(-1)!.case_id); // wraps, nothing cut off
});
