// C1-008 最小證據查詢 (FR-C1-008, owner W7, profile fake, mode ui). TDD RED until S1 lands.
// Given 已有真 smoke run metadata
// When 進 task detail 查看 run/報告
// Then 正確 run/commit/status 顯示，非該專案不可讀
import path from 'node:path';
import { request as pwRequest } from '@playwright/test';
import { test, expect, checkpoint } from '../support/fixtures';
import {
  draftTask, engineAdmin, engineLogin, engineUrl, guardPage, newestS0Run, ROOT, seedBoard, taskPageUrl, webLogin,
} from '../support/s1';

test('C1-008 | 最小證據查詢', {
  annotation: [{ type: 'case_id', description: 'C1-008' }, { type: 'requirement_id', description: 'FR-C1-008' }],
}, async ({ page, request, browser, consoleGuard }, info) => {
  test.setTimeout(180_000);
  const label = `C1-008-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const task = await draftTask(op, seeded.projectId, `${label} 任務`);

  // A REAL S0 run (newest with a manifest) registered against this project/task.
  const run = newestS0Run();
  const m = run.manifest;
  expect(m.run_id && m.commit_sha && m.verdict, 'S0 manifest has run_id/commit_sha/verdict').toBeTruthy();
  engineAdmin('import-run', '--run-dir', run.dir, '--project-id', seeded.projectId, '--task-id', task.id);

  // API agrees with the manifest.
  const runs = (await op.ok<{ items: { run_id: string; commit_sha: string; candidate_sha?: string | null; status: string; case_ids?: string[] }[] }>(
    `/tasks/${task.id}/test-runs`)).items;
  expect(runs.map((r) => r.run_id), 'task lists exactly the imported run').toEqual([m.run_id]);
  expect(runs[0].commit_sha).toBe(m.commit_sha);
  expect(runs[0].candidate_sha ?? null).toBe(m.candidate_sha ?? null);
  expect(runs[0].status).toBe(m.verdict);
  expect([...(runs[0].case_ids ?? [])].sort()).toEqual(m.results.map((r) => r.case_id).sort());
  const one = await op.get(`/test-runs/${m.run_id}`);
  expect(one.status, 'operator can read the run').toBe(200);
  expect(one.body.run_id).toBe(m.run_id);

  // Web: task detail and run page show the right run/commit/status.
  await webLogin(page, 'operator');
  await page.goto(taskPageUrl(seeded.projectId, task.id));
  const row = page.getByTestId('run-row');
  await expect(row, 'task detail lists one run').toHaveCount(1);
  await expect(row).toHaveAttribute('data-run-id', m.run_id);
  await expect(row).toHaveAttribute('data-commit-sha', m.commit_sha);
  await expect(row).toHaveAttribute('data-status', m.verdict);
  await checkpoint(page, info, '01-task-detail-run');
  await page.goto(`${engineUrl()}/test-runs/${m.run_id}`);
  await expect(page.getByTestId('run-row')).toHaveAttribute('data-run-id', m.run_id);
  await expect(page.getByTestId('run-row')).toHaveAttribute('data-commit-sha', m.commit_sha);
  await expect(page.getByTestId('run-row')).toHaveAttribute('data-status', m.verdict);
  await checkpoint(page, info, '02-run-page');

  // Outsider (no project permission): API denies, page shows no run data.
  const outsiderApiCtx = await pwRequest.newContext();
  const outsiderCtx = await browser.newContext({
    locale: 'zh-TW', timezoneId: 'Asia/Taipei', viewport: { width: 1440, height: 900 },
    recordVideo: { dir: info.outputPath('outsider-video'), size: { width: 1440, height: 900 } },
  });
  try {
    const outsider = await engineLogin(outsiderApiCtx, 'outsider');
    for (const p of [`/test-runs/${m.run_id}`, `/tasks/${task.id}/test-runs`, `/test-runs/${m.run_id}/evidence`]) {
      const r = await outsider.get(p);
      expect([403, 404], `outsider GET ${p} denied (got ${r.status})`).toContain(r.status);
      expect(JSON.stringify(r.body ?? ''), `outsider GET ${p} leaks no run data`).not.toContain(m.commit_sha);
    }
    const listed = await outsider.get('/test-runs');
    if (listed.status === 200) expect(JSON.stringify(listed.body), 'outsider run list excludes the run').not.toContain(m.run_id);
    else expect([403, 404]).toContain(listed.status);

    const op2 = await outsiderCtx.newPage();
    guardPage(op2, consoleGuard, 'outsider');
    consoleGuard.allow(/\[outsider\]: Failed to load resource: the server responded with a status of 40[34]/,
      'outsider is denied the run/task resources (the negative check under test)');
    await webLogin(op2, 'outsider');
    for (const url of [`${engineUrl()}/test-runs/${m.run_id}`, taskPageUrl(seeded.projectId, task.id)]) {
      await op2.goto(url);
      await expect(op2.getByTestId('error-banner'), `outsider sees a denial at ${new URL(url).pathname}`).toBeVisible();
      await expect(op2.getByTestId('run-row')).toHaveCount(0);
      await expect(op2.locator('body'), 'no commit sha leaked to outsider').not.toContainText(m.commit_sha);
    }
    await checkpoint(op2, info, '03-outsider-denied');
  } finally {
    await outsiderCtx.close();
    await outsiderApiCtx.dispose();
  }

  await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
    case_id: 'C1-008', project_id: seeded.projectId, task_id: task.id, run_dir: path.relative(ROOT, run.dir),
    run_id: m.run_id, commit_sha: m.commit_sha, status: m.verdict }, null, 2) });
});
