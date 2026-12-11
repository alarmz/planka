// B0-002 原生看板重啟 (FR-B0-002, owner W8, profile fake, mode ui).
// Given 已有卡片與附件; When 重啟 app/DB 並重新登入; Then 卡片、清單、附件、權限不變，無重複資料
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { test, expect, checkpoint, uiLogin, PlankaApi, seedBoardWithCardAndAttachment } from '../support/fixtures';

const ROOT = path.resolve(__dirname, '../../..');
const startedAt = () => ['planka', 'postgres'].map((s) =>
  execFileSync('docker', ['inspect', '-f', '{{.State.StartedAt}}', `${process.env.CC_STACK_NAME ?? 'ccs0'}-${s}-1`], { encoding: 'utf8' }).trim());
const fingerprint = () => execFileSync('bash', [path.join(ROOT, 'scripts/stack-fingerprint.sh'), process.env.CC_STACK_NAME ?? 'ccs0'], { encoding: 'utf8' });

test('B0-002 | 原生看板重啟', {
  annotation: [{ type: 'case_id', description: 'B0-002' }, { type: 'requirement_id', description: 'FR-B0-002' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(300_000);
  consoleGuard.allow(/WebSocket connection to 'ws:\/\/127\.0\.0\.1:\d+\/socket\.io\/.*net::ERR_CONNECTION_(REFUSED|RESET|CLOSED)/, 'realtime socket drops while the app container restarts (the case under test)');
  consoleGuard.allow(/Failed to load resource: net::ERR_CONNECTION_(REFUSED|RESET)/, 'requests in flight during the restart window');
  const label = `B0-002-${Date.now()}`;
  const seeded = await seedBoardWithCardAndAttachment(await PlankaApi.login(request), request, label);

  await uiLogin(page);
  await page.goto(`/boards/${seeded.board.id}`);
  await expect(page.getByText(`${label} 卡片`)).toBeVisible();
  await checkpoint(page, info, '01-before-restart');
  const before = fingerprint();
  const startedBefore = startedAt();

  execFileSync('bash', [path.join(ROOT, 'scripts/stack-restart.sh')], { stdio: 'inherit', timeout: 280_000 });
  const startedAfter = startedAt();
  expect(startedAfter[0], 'planka container really restarted').not.toBe(startedBefore[0]);
  expect(startedAfter[1], 'postgres container really restarted').not.toBe(startedBefore[1]);

  // Session survives or re-login is required; either way the user must get back in through the real form.
  await page.context().clearCookies();
  await uiLogin(page);
  await page.goto(`/boards/${seeded.board.id}`);
  await expect(page.getByText(`${label} 清單`)).toBeVisible();
  await expect(page.getByText(`${label} 卡片`)).toHaveCount(1);
  await page.getByText(`${label} 卡片`).click();
  await expect(page.locator('.ui.modal').getByText(seeded.attachmentName)).toBeVisible();
  await checkpoint(page, info, '02-after-restart');

  const after = fingerprint();
  expect(after, 'DB counts, card digest and attachment file digest unchanged across restart').toBe(before);
  const api = await PlankaApi.login(request);
  const card = await api.get(`/api/cards/${seeded.card.id}`);
  expect(card.item.listId).toBe(seeded.list.id);
  expect((await request.get(`/api/cards/${seeded.card.id}`)).status(), 'unauthenticated still rejected').toBe(401);
  await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({ case_id: 'B0-002', before, after }, null, 2) });
});
