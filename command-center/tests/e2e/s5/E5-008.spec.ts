// E5-008 artifact ACL 與 XSS (FR-E5-008, owner W7, profile fake, mode ui). ADR-0016 §3.
// Given 兩專案及不可信 HTML/zip
// When 嘗試跨專案下載/任意路徑/嵌入惡意報告
// Then 拒絕越權/路徑；report 隔離，不執行主站腳本
import { test, expect, checkpoint } from '../support/fixtures';
import { dbq, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { grant } from '../support/s3';
import { importCatalog, importRun, officialRuns, verifiesClean } from '../support/s5';

test('E5-008 | artifact ACL 與 XSS', {
  annotation: [{ type: 'case_id', description: 'E5-008' }, { type: 'requirement_id', description: 'FR-E5-008' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(240_000);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 404/, 'cross-project / path probes answered 404 (the case under test)');
  const run = officialRuns().filter((r) => r.manifest.artifacts.some((a) => a.type === 'html_report') && r.manifest.artifacts.some((a) => a.type === 'trace'))
    .reverse().find(verifiesClean);
  expect(run, 'precondition: a signed run with an HTML report (untrusted HTML with scripts) and a trace zip (BLOCKED otherwise)').toBeTruthy();
  const a = await seedBoard(request, `E5-008a-${Date.now()}`);
  const b = await seedBoard(request, `E5-008b-${Date.now()}`);
  importCatalog();
  const runId = importRun(run!.dir, a.projectId);
  grant('viewer', b.projectId); // the viewer sees project B only
  const op = await engineLogin(request, 'operator');
  const items = (await op.ok<{ items: { id: string; type: string }[] }>(`/test-runs/${runId}/evidence-items`)).items;
  const report = items.find((i) => i.type === 'html_report')!;
  const trace = items.find((i) => i.type === 'trace')!;

  // Cross-project and path probes from the viewer's real browser session: 404, nothing served.
  await webLogin(page, 'viewer');
  const probe = async (p: string) => page.evaluate(async (u) => { const r = await fetch(u, { credentials: 'same-origin' }); return { s: r.status, n: (await r.arrayBuffer()).byteLength, ct: r.headers.get('content-type') }; }, p);
  for (const p of [`/api/v1/evidence/${report.id}/content`, `/api/v1/evidence/${trace.id}/content`, `/api/v1/test-runs/${runId}/evidence-items`,
    `/api/v1/test-runs/${runId}/evidence`, '/api/v1/evidence/..%2F..%2F.state%2Fs1.env/content', '/api/v1/evidence/%2Fetc%2Fpasswd/content']) {
    const r = await probe(p);
    expect(r.s, `viewer of another project: ${p}`).toBe(404);
    expect(r.ct ?? '', 'no evidence bytes').toContain('application/json');
  }
  await page.goto(`${engineUrl()}/test-runs/${runId}`);
  await expect(page.getByTestId('error-banner')).toBeVisible();
  await expect(page.getByTestId('evidence-video')).toHaveCount(0);
  await checkpoint(page, info, '01-viewer-denied');
  const denied = dbq<{ n: number }>("select count(*)::int as n from engine.audit where action = 'evidence.read' and object = $1 and result like 'denied%'", [`evidence:${report.id}`]);
  expect(denied[0].n, 'cross-project attempt audited').toBeGreaterThan(0);

  // The untrusted report (HTML with scripts) and the trace zip are downloads under a sandbox CSP; the app never runs them.
  await page.context().clearCookies();
  await webLogin(page, 'operator');
  for (const i of [report, trace]) {
    const r = await page.request.get(`${engineUrl()}/api/v1/evidence/${i.id}/content`);
    expect(r.status()).toBe(200);
    const h = r.headers();
    expect(h['content-disposition'], `${i.type} is a download`).toMatch(/^attachment/);
    expect(h['content-security-policy'], `${i.type} sandboxed`).toContain('sandbox');
    expect(h['x-content-type-options']).toBe('nosniff');
    expect(h['content-type'], `${i.type} never served as HTML`).not.toContain('html');
  }
  let dialogs = 0;
  page.on('dialog', async (d) => { dialogs += 1; await d.dismiss(); });
  const [download] = await Promise.all([page.waitForEvent('download'),
    page.evaluate((u) => { const a = document.createElement('a'); a.href = u; document.body.appendChild(a); a.click(); }, `/api/v1/evidence/${report.id}/content`)]);
  expect(download.suggestedFilename()).toMatch(/\.html$/);
  await page.goto(`${engineUrl()}/test-runs/${runId}`);
  await expect(page.getByTestId('run-evidence')).toBeVisible();
  expect(await page.locator('iframe, object, embed').count(), 'the app embeds no report').toBe(0);
  expect(dialogs, 'no script from a report ran in the app').toBe(0);
  await checkpoint(page, info, '02-report-isolated');
});
