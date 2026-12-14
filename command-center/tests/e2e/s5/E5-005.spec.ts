// E5-005 測試重跑白名單 (FR-E5-005, owner W7, profile fake, mode ui). ADR-0016 §5.
// Given 已登錄測試、授權使用者
// When 從 UI 重跑同 commit，再提交任意 shell
// Then 產生新 run ID；拒絕任意命令；舊歷史保留
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, pollUntil, seedBoard, webLogin } from '../support/s1';
import { importCatalog, importRun, runAt, rerunWorkerFor, stackHead } from '../support/s5';

const CASE = 'C1-007'; // short registered terminal case (its run at the stack's commit exists before the e2e suite)

test('E5-005 | 測試重跑白名單', {
  annotation: [{ type: 'case_id', description: 'E5-005' }, { type: 'requirement_id', description: 'FR-E5-005' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(600_000);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 422/, 'step 3: the refused free-form rerun (the case under test)');
  const head = stackHead();
  const prior = runAt(head, CASE);
  expect(prior, `precondition: a signed official run of the stack's commit ${head.slice(0, 12)} exists (BLOCKED otherwise)`).not.toBeNull();
  const seeded = await seedBoard(request, `E5-005-${Date.now()}`);
  importCatalog();
  const oldId = importRun(prior!.dir, seeded.projectId);
  const op = await engineLogin(request, 'operator');

  // From the UI: the case page offers only this case, commits that already ran, and the approved env; no command input.
  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/tests/cases/${CASE}`);
  const form = page.getByTestId('rerun');
  await expect(form).toBeVisible();
  await expect(form.locator('textarea, input[type=text]'), 'no free-form input on the rerun form').toHaveCount(0);
  await page.getByTestId('rerun-commit').selectOption(head);
  await checkpoint(page, info, '01-rerun-form');
  await page.getByTestId('rerun-submit').click();
  const result = page.getByTestId('rerun-result');
  await expect(result).toContainText('新的 run');
  const newId = (await result.textContent())!.match(/[0-9a-f-]{36}/)![0];
  expect(newId).not.toBe(oldId);
  await checkpoint(page, info, '02-queued');

  // The verification worker executes it at the same commit; the new run has the new id; the old run stays.
  const w = rerunWorkerFor(newId);
  expect(w.state, `worker: ${JSON.stringify(w)}`).toBe('done');
  const run = await pollUntil(() => op.get(`/test-runs/${newId}`), (r) => r.status === 200, { timeoutMs: 60_000, message: 'rerun imported' });
  expect(run.body.commit_sha, 'same commit').toBe(head);
  expect(run.body.case_ids).toEqual([CASE]);
  expect((await op.get(`/test-runs/${oldId}`)).status, 'old run kept').toBe(200);
  await page.goto(`${engineUrl()}/tests/cases/${CASE}`);
  await expect(page.locator(`[data-testid=case-run][data-run-id="${newId}"]`)).toBeVisible();
  await expect(page.locator(`[data-testid=case-run][data-run-id="${oldId}"]`)).toBeVisible();
  await checkpoint(page, info, '03-history-kept');

  // Anything but registered ids / known commit / approved env is refused; there is no shell.
  for (const body of [{ case_ids: [CASE], commit_sha: head, env: 'fake', command: 'id; cat /etc/passwd' },
    { case_ids: [`${CASE}; rm -rf /`], commit_sha: head, env: 'fake' }, { case_ids: [CASE], commit_sha: head, env: 'bash -c id' }]) {
    const r = await op.post('/test-runs', body);
    expect(r.status, `refused: ${JSON.stringify(body)}`).toBe(422);
  }
  const before = (await op.ok<{ items: unknown[] }>('/test-runs')).items.length;
  await page.evaluate(async () => {
    await fetch('/api/v1/test-runs', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify({ case_ids: ['C1-007'], commit_sha: 'x', env: 'fake', shell: 'id' }) });
  });
  expect((await op.ok<{ items: unknown[] }>('/test-runs')).items.length, 'a refused request queues nothing').toBe(before);
});
