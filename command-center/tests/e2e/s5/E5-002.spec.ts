// E5-002 成功失敗影片及 trace (FR-E5-002, owner W7, profile fake, mode ui). ADR-0016 §2-§4.
// Given 同 case 有 PASS/FAIL runs
// When 播放兩段影片、開截圖、下載 trace/report
// Then 皆有效可讀、SHA/run 正確，失敗未被覆蓋
import fs from 'node:fs';
import { test, expect, checkpoint } from '../support/fixtures';
import { engineUrl, seedBoard, webLogin } from '../support/s1';
import { failThenPass, importCatalog, importRun, sha256, type FoundRun } from '../support/s5';

test('E5-002 | 成功失敗影片及 trace', {
  annotation: [{ type: 'case_id', description: 'E5-002' }, { type: 'requirement_id', description: 'FR-E5-002' }],
}, async ({ page, request }, info) => {
  test.setTimeout(240_000);
  const fx = failThenPass();
  expect(fx, 'precondition: a signed FAIL run and a later PASS run of one case on this host (BLOCKED otherwise)').not.toBeNull();
  const { caseId, fail, pass } = fx!;
  const seeded = await seedBoard(request, `E5-002-${Date.now()}`);
  importCatalog();
  const runs: [string, FoundRun, string][] = [[importRun(fail.dir, seeded.projectId), fail, 'FAIL'], [importRun(pass.dir, seeded.projectId), pass, 'PASS']];
  await webLogin(page, 'operator');

  for (const [runId, run, status] of runs) {
    await page.goto(`${engineUrl()}/test-runs/${runId}`);
    await expect(page.locator(`[data-testid=run-row][data-run-id="${runId}"]`)).toHaveAttribute('data-commit-sha', run.manifest.commit_sha);
    const box = page.locator(`[data-testid=evidence-case][data-case-id="${caseId}"]`);
    await expect(box).toBeVisible();
    // The video plays: metadata decodes to a real duration and playback advances.
    const want = run.manifest.artifacts.find((a) => a.case_id === caseId && a.type === 'video')!;
    const video = box.locator(`[data-testid=evidence-video][data-sha256="${want.sha256}"]`);
    await expect(video).toBeVisible();
    const played = await video.evaluate(async (v: HTMLVideoElement) => {
      v.muted = true;
      if (v.readyState < 1) await new Promise((r) => v.addEventListener('loadedmetadata', r, { once: true }));
      await v.play();
      await new Promise((r) => setTimeout(r, 1500));
      v.pause();
      return { duration: v.duration, t: v.currentTime, w: v.videoWidth };
    });
    expect(played.w, `${status} video decodes`).toBeGreaterThan(0);
    expect(played.t, `${status} video plays`).toBeGreaterThan(0);
    // The bytes served are exactly the recorded evidence (hash), for the right run.
    const vid = await video.getAttribute('data-evidence-id');
    const body = await (await page.request.get(`${engineUrl()}/api/v1/evidence/${vid}/content`)).body();
    expect(sha256(body), `${status} video bytes = manifest sha256`).toBe(want.sha256);
    // A screenshot opens as an image.
    const shot = box.getByTestId('evidence-screenshot').first();
    await expect(shot).toBeVisible();
    expect(await shot.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth), `${status} screenshot decodes`).toBeGreaterThan(0);
    // Trace downloads intact.
    const trace = run.manifest.artifacts.find((a) => a.case_id === caseId && a.type === 'trace')!;
    const dl = box.locator('[data-testid=evidence-file][data-type=trace] [data-testid=evidence-download]').first();
    const [download] = await Promise.all([page.waitForEvent('download'), dl.click()]);
    const file = await download.path();
    expect(sha256(fs.readFileSync(file!)), `${status} trace = manifest sha256`).toBe(trace.sha256);
    await checkpoint(page, info, `run-${status}`);
  }
  // The run report (untrusted HTML) downloads; it does not open in the app.
  const report = pass.manifest.artifacts.find((a) => a.type === 'html_report');
  if (report) {
    const rl = page.locator('[data-testid=evidence-file][data-type=html_report] [data-testid=evidence-download]').first();
    const [d] = await Promise.all([page.waitForEvent('download'), rl.click()]);
    expect(sha256(fs.readFileSync((await d.path())!))).toBe(report.sha256);
  }
  // The failure is not overwritten by the later pass.
  await page.goto(`${engineUrl()}/tests/cases/${caseId}`);
  await expect(page.locator(`[data-testid=case-run][data-run-id="${runs[0][0]}"]`)).toHaveAttribute('data-status', 'FAIL');
  await expect(page.locator(`[data-testid=case-run][data-run-id="${runs[1][0]}"]`)).toHaveAttribute('data-status', 'PASS');
  await checkpoint(page, info, 'history-both');
});
