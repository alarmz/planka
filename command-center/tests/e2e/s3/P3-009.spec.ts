// P3-009 附件及惡意輸入 (FR-P3-009, owner W7, profile fake, mode ui). TDD RED until S3 lands (ADR-0012 §8).
// Given 合成惡意檔名/HTML/超限檔案
// When 上傳、開啟、嘗試未授權下載
// Then 限制及脫敏正確；無 XSS/path traversal；拒絕越權
import { request as pwRequest } from '@playwright/test';
import { test, expect, checkpoint } from '../support/fixtures';
import { dbq, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { createSpec, PNG_1PX, upload } from '../support/s3';

// Synthetic, obviously fake token shape (never a real credential): exercises the secret scan.
const FAKE_SECRET = `token glpat-${'x'.repeat(20)} 不應外送`;

test('P3-009 | 附件及惡意輸入', {
  annotation: [{ type: 'case_id', description: 'P3-009' }, { type: 'requirement_id', description: 'FR-P3-009' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(180_000);
  // SPEC §9.3: hostile uploads the case makes through the UI on purpose; each must be refused by the server.
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 415 \(Unsupported Media Type\)$/,
    'step 2: fake.png / icon.svg / run.exe refused by type sniffing');
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 413 \(Request Entity Too Large\)$/,
    'step 2: big.png refused by the 5 MiB limit');
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 422 \(Unprocessable Entity\)$/,
    'step 3: sending an attachment with a secret to the model is refused (secret_detected)');
  const label = `P3-009-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const spec = await createSpec(op, seeded.projectId, `${label} 附件`);
  const dialogs: string[] = [];
  page.on('dialog', async (d) => { dialogs.push(d.message()); await d.dismiss(); });
  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/specs/${spec.id}`);
  const attach = page.getByTestId('msg-attach');
  const chips = page.getByTestId('attachment-chip');

  // 1. A real PNG with a hostile name: accepted, name sanitized, shown as text (no markup, no script).
  const evil = '../../etc/passwd<img src=x onerror=alert(1)>.png';
  await attach.setInputFiles({ name: evil, mimeType: 'image/png', buffer: PNG_1PX });
  await expect(chips).toHaveCount(1);
  await expect(chips.first()).not.toContainText('../');
  await expect(chips.first().locator('img[src="x"]'), 'filename never becomes markup').toHaveCount(0);
  const stored = dbq<{ id: string; filename: string; storage_key: string }>(
    'select id::text, filename, storage_key from engine.attachments where project_id = $1 order by created_at', [seeded.projectId]);
  expect(stored).toHaveLength(1);
  expect(stored[0].filename).not.toMatch(/[\/\\<>]/);
  expect(stored[0].storage_key, 'storage location never derived from the name').toBe(stored[0].id);
  await checkpoint(page, info, '01-hostile-name-sanitized');

  // 2. HTML disguised as PNG, SVG, an executable, an oversize file: all refused with a visible reason.
  const refusals: [string, string, Buffer, number][] = [
    ['fake.png', 'image/png', Buffer.from('<html><script>alert(1)</script></html>'), 415],
    ['icon.svg', 'image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'), 415],
    ['run.exe', 'application/octet-stream', Buffer.from('MZ\x90\x00'), 415],
    ['big.png', 'image/png', Buffer.concat([PNG_1PX, Buffer.alloc(6 * 1024 * 1024)]), 413],
  ];
  for (const [name, type, buf, code] of refusals) {
    const r = await upload(request, seeded.projectId, name, type, buf);
    expect(r.status, `${name} refused by the API`).toBe(code);
    await attach.setInputFiles({ name, mimeType: type, buffer: buf });
    await expect(page.getByTestId('error-banner'), `${name} refusal shown`).toContainText(name.split('.')[0]);
  }
  expect(dbq<{ n: number }>('select count(*)::int n from engine.attachments where project_id = $1', [seeded.projectId])[0].n).toBe(1);
  await checkpoint(page, info, '02-refused-uploads');

  // 3. A text file containing a token: stored but flagged, and it cannot be sent to the model.
  await attach.setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from(FAKE_SECRET) });
  await expect(page.locator('[data-testid=attachment-chip][data-sensitivity="secret"]'), 'secret flagged in the UI').toHaveCount(1);
  await page.getByTestId('msg-input').fill('請參考附件');
  await page.getByTestId('msg-send').click();
  await expect(page.getByTestId('error-banner'), 'sending a secret to the model is blocked').toContainText(/secret|秘密/);
  const secretId = dbq<{ id: string }>(`select id::text from engine.attachments where project_id = $1 and sensitivity = 'secret'`, [seeded.projectId])[0].id;
  const viaApi = await op.post(`/specs/${spec.id}/messages`, { body_markdown: 'x', attachment_ids: [secretId] });
  expect([viaApi.status, (viaApi.body as { code?: string }).code]).toEqual([422, 'secret_detected']);
  expect(dbq<{ n: number }>('select count(*)::int n from engine.spec_messages where spec_id = $1', [spec.id])[0].n, 'nothing sent').toBe(0);
  await checkpoint(page, info, '03-secret-blocked');

  // 4. Markdown with script/HTML renders inert.
  await page.getByTestId('msg-input').fill('<script>alert(2)</script> <img src=x onerror=alert(3)> [x](javascript:alert(4))');
  await page.getByTestId('msg-send').click();
  await expect(page.getByTestId('msg-row')).toHaveCount(2, { timeout: 15_000 });
  await expect(page.getByTestId('msg-row').first().locator('script, img[src="x"], a[href^="javascript"]')).toHaveCount(0);
  await page.waitForTimeout(1_000);
  expect(dialogs, 'no script ever ran').toEqual([]);

  // 5. Download headers: no sniffing, sandboxed, images inline, the rest as attachment. Traversal paths are not files.
  const png = await request.get(`${engineUrl()}/api/v1/attachments/${stored[0].id}/content`);
  expect(png.status()).toBe(200);
  expect(png.headers()['x-content-type-options']).toBe('nosniff');
  expect(png.headers()['content-security-policy']).toContain('sandbox');
  expect(png.headers()['content-disposition']).toMatch(/^inline/);
  const txt = await request.get(`${engineUrl()}/api/v1/attachments/${secretId}/content`);
  expect(txt.headers()['content-disposition']).toMatch(/^attachment/);
  for (const p of ['..%2F..%2Fetc%2Fpasswd', '../../etc/passwd', `${stored[0].id}%00.png`]) {
    const r = await request.get(`${engineUrl()}/api/v1/attachments/${p}/content`);
    expect([400, 404], `traversal ${p}`).toContain(r.status());
    expect(await r.text()).not.toContain('root:');
  }

  // 6. Unauthorized download: someone without the project sees nothing.
  const outsider = await pwRequest.newContext();
  await engineLogin(outsider, 'outsider');
  expect((await outsider.get(`${engineUrl()}/api/v1/attachments/${stored[0].id}/content`)).status()).toBe(404);
  const anon = await pwRequest.newContext();
  expect((await anon.get(`${engineUrl()}/api/v1/attachments/${stored[0].id}/content`)).status()).toBe(401);
  await checkpoint(page, info, '04-inert-markdown');
  await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
    case_id: 'P3-009', stored, dialogs, refusals: refusals.map(([n, , , c]) => [n, c]) }, null, 2) });
  await outsider.dispose();
  await anon.dispose();
});
