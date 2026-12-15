// P3-001 規格討論及圖片 (FR-P3-001, owner W7, profile fake, mode ui). TDD RED until S3 lands (ADR-0012 §2, §8).
// Given 有效 project member、fixture conversation
// When 輸入 Markdown、上傳圖片、續談及儲存草稿
// Then 訊息/附件與 session 正確保留，未產生開發副作用
import crypto from 'node:crypto';
import { test, expect, checkpoint } from '../support/fixtures';
import { dbq, engineLogin, engineUrl, guardPage, seedBoard, webLogin } from '../support/s1';
import { conversationFixture, PNG_1PX } from '../support/s3';

const count = (sql: string, params: unknown[] = []) => Number(dbq<{ n: number }>(sql, params)[0].n);

test('P3-001 | 規格討論及圖片', {
  annotation: [{ type: 'case_id', description: 'P3-001' }, { type: 'requirement_id', description: 'FR-P3-001' }],
}, async ({ page, request, browser, consoleGuard }, info) => {
  test.setTimeout(180_000);
  const label = `P3-001-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const fixture = conversationFixture();
  const sideEffects = () => ({
    tasks: count('select count(*)::int n from engine.tasks where project_id = $1', [seeded.projectId]),
    attempts: count('select count(*)::int n from engine.attempts'),
    leases: count('select count(*)::int n from engine.leases'),
  });
  const before = sideEffects();

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/projects/${seeded.projectId}/specs`);
  await page.getByTestId('spec-title').fill(`${label} 匯出功能`);
  await page.getByTestId('spec-new').click();
  await expect(page, 'navigated to the new spec').toHaveURL(/\/specs\/[0-9a-f-]{36}$/);
  const specId = page.url().split('/').pop()!;

  // Turn 1: Markdown + an image.
  await page.getByTestId('msg-input').fill('**匯出** 需求：\n\n- 支援 CSV\n- 見附圖草稿');
  await page.getByTestId('msg-attach').setInputFiles({ name: '草圖.png', mimeType: 'image/png', buffer: PNG_1PX });
  await expect(page.getByTestId('attachment-chip'), 'image uploaded and staged').toHaveCount(1);
  await page.getByTestId('msg-send').click();
  const rows = page.getByTestId('msg-row');
  await expect(rows, 'user turn + fixture agent reply').toHaveCount(2, { timeout: 15_000 });
  await expect(rows.nth(0)).toHaveAttribute('data-author-kind', 'user');
  await expect(rows.nth(0).locator('strong'), 'Markdown bold rendered as an element').toHaveText('匯出');
  await expect(rows.nth(0).locator('img'), 'image preview inline').toHaveCount(1);
  await expect(rows.nth(1)).toHaveAttribute('data-author-kind', 'agent');
  await expect(rows.nth(1)).toContainText('匯出格式只要');
  await checkpoint(page, info, '01-first-turn-with-image');

  // Turn 2 (continue): the fixture agent proposes a DAG; adopt it into the draft and save.
  await page.getByTestId('msg-input').fill('只要 CSV，保留欄位順序。');
  await page.getByTestId('msg-send').click();
  await expect(rows).toHaveCount(4, { timeout: 15_000 });
  await page.getByTestId('proposal-adopt').click();
  await expect(page.getByTestId('proposal-editor')).toHaveValue(/"key": ?"A"/);
  await page.getByTestId('draft-editor').fill('# 匯出功能\n\n- 匯出 CSV\n- 保留欄位順序\n\n![草圖](附件)');
  await page.getByTestId('draft-save').click();
  await expect(page.getByTestId('revision-row'), 'draft revision 1 saved').toHaveCount(1);
  await expect(page.getByTestId('revision-row').first()).toHaveAttribute('data-status', 'draft');
  await checkpoint(page, info, '02-draft-saved');

  // The session survives a brand-new browser session (re-login), with the image and the draft intact.
  const ctx2 = await browser.newContext();
  const p2 = await ctx2.newPage();
  guardPage(p2, consoleGuard, 'operator-relogin');  // SPEC §9.3: every page (internal review R9)
  await webLogin(p2, 'operator');
  await p2.goto(`${engineUrl()}/specs/${specId}`);
  await expect(p2.getByTestId('msg-row'), 'whole conversation restored').toHaveCount(4);
  await expect(p2.getByTestId('msg-row').nth(0).locator('img')).toHaveCount(1);
  await expect(p2.getByTestId('msg-row').nth(3)).toContainText(fixture.turns[1].body_markdown.split('\n')[0].slice(0, 10));
  await expect(p2.getByTestId('revision-row')).toHaveCount(1);
  await checkpoint(p2, info, '03-restored-in-new-session');
  await ctx2.close();

  // Stored bytes are the uploaded bytes; the conversation is in the DB, not only in the page.
  const att = dbq<{ id: string; sha256: string; bytes: number }>(
    'select id::text, sha256, bytes from engine.attachments where project_id = $1', [seeded.projectId]);
  expect(att, 'exactly one attachment stored').toHaveLength(1);
  expect(att[0].sha256).toBe(crypto.createHash('sha256').update(PNG_1PX).digest('hex'));
  const dl = await request.get(`${engineUrl()}/api/v1/attachments/${att[0].id}/content`);
  expect(dl.status()).toBe(200);
  expect(Buffer.from(await dl.body()).equals(PNG_1PX), 'download returns the exact bytes').toBe(true);
  expect(count('select count(*)::int n from engine.spec_messages where spec_id = $1', [specId])).toBe(4);
  const rev = await op.ok<{ items: { revision: number; status: string; attachment_ids: string[] }[] }>(`/specs/${specId}/revisions`);
  expect(rev.items.map((r) => [r.revision, r.status])).toEqual([[1, 'draft']]);

  // No development side effects: discussion never creates tasks, attempts or leases.
  const after = sideEffects();
  expect(after, 'no task/attempt/lease created by the discussion').toEqual(before);
  await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
    case_id: 'P3-001', spec_id: specId, messages: 4, attachment: att[0], side_effects: { before, after } }, null, 2) });
});
