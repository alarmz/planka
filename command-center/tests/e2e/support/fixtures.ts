// Shared E2E fixtures (W8). Real app only: no route.fulfill of product APIs (SPEC §9.3).
import { test as base, expect, type Page, type APIRequestContext, type TestInfo } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

export const ADMIN = {
  email: process.env.CC_ADMIN_EMAIL ?? '',
  password: process.env.CC_ADMIN_PASSWORD ?? '',
};

/** Attach a named checkpoint screenshot (SPEC §9.3: every acceptance checkpoint). */
export async function checkpoint(page: Page, info: TestInfo, name: string) {
  await info.attach(`checkpoint-${name}`, { body: await page.screenshot(), contentType: 'image/png' });
}

/**
 * Planka admin API token, shared across tests/processes of one stack via a 0600 file in .state.
 * Planka 2.3.1 rate-limits logins (10 per identifier / 60 s, AUTH_RATE_LIMIT_*); re-logging in for every helper call
 * trips it on cumulative regressions. The cached token is validated (GET /api/users/me) before use; a 401 forces a fresh login.
 */
export async function plankaAdminToken(request: APIRequestContext, base: string, email: string, password: string): Promise<string> {
  const stack = process.env.CC_STACK_NAME ?? 'ccs0';
  if (!/^ccs[0-9][a-z0-9]*$/.test(stack)) throw new Error(`refusing non-test stack ${stack}`);
  const file = path.resolve(__dirname, '../../../.state', `${stack}.planka-admin-token`);
  if (fs.existsSync(file)) {
    const cached = fs.readFileSync(file, 'utf8').trim();
    const me = await request.get(`${base}/api/users/me`, { headers: { Authorization: `Bearer ${cached}` }, failOnStatusCode: false });
    if (me.ok()) return cached;
  }
  let res = await request.post(`${base}/api/access-tokens`, { data: { emailOrUsername: email, password }, failOnStatusCode: false });
  if (res.status() === 403) {
    const body = await res.json();
    if (body.pendingToken) {
      const terms = await (await request.get(`${base}/api/terms`)).json().catch(() => ({}));
      res = await request.post(`${base}/api/access-tokens/accept-terms`, {
        data: { pendingToken: body.pendingToken, signature: terms?.item?.signature }, failOnStatusCode: false,
      });
    }
  }
  expect(res.ok(), `API login status ${res.status()}`).toBeTruthy();
  const token: string = (await res.json()).item;
  fs.writeFileSync(file, token, { mode: 0o600 });
  return token;
}

/** Independent server-side API client (verifies persistence apart from what the UI shows). */
export class PlankaApi {
  constructor(private request: APIRequestContext, private token = '') {}
  static async login(request: APIRequestContext) {
    const api = new PlankaApi(request);
    api.token = await plankaAdminToken(request, process.env.E2E_BASE_URL ?? 'http://127.0.0.1:47100', ADMIN.email, ADMIN.password);
    return api;
  }
  private h() { return { Authorization: `Bearer ${this.token}` }; }
  async get(path: string) {
    const res = await this.request.get(path, { headers: this.h() });
    expect(res.ok(), `GET ${path} -> ${res.status()}`).toBeTruthy();
    return res.json();
  }
  async getRaw(path: string) { return this.request.get(path, { headers: this.h() }); }
}

/** Console guard: every error fails the test unless the test explicitly declares it expected (SPEC §9.3). */
export type ConsoleGuard = { errors: string[]; allow: (pattern: RegExp, why: string) => void };
type Fixtures = { consoleGuard: ConsoleGuard };

export const test = base.extend<Fixtures>({
  // Fail on unexpected console errors / page errors (SPEC §9.3).
  consoleGuard: [async ({ page }, use, info) => {
    const errors: string[] = [];
    const allowed: { pattern: RegExp; why: string }[] = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    await use({ errors, allow: (pattern, why) => allowed.push({ pattern, why }) });
    const unexpected = errors.filter((e) => !allowed.some((a) => a.pattern.test(e)));
    await info.attach('console-errors.json', { contentType: 'application/json', body: JSON.stringify({
      all: errors, allowed: allowed.map((a) => ({ pattern: String(a.pattern), why: a.why })), unexpected }, null, 2) });
    expect(unexpected, 'unexpected browser console errors').toEqual([]);
  }, { auto: true }],
});
export { expect };

/** UI login via the real form, accepting first-login end-user terms when shown. */
export async function uiLogin(page: Page) {
  await page.goto('/');
  await page.getByLabel('郵箱或使用者名稱').or(page.getByRole('textbox').first()).first().fill(ADMIN.email);
  await page.locator('input[type=password]').fill(ADMIN.password);
  await page.getByRole('button', { name: '登入' }).click();
  const terms = page.getByRole('button', { name: '繼續' });
  const home = page.getByRole('button', { name: '創建專案' }).first();
  await expect(terms.or(home)).toBeVisible();
  if (await terms.isVisible()) {
    const boxes = page.locator('.ui.checkbox');
    for (let i = 0; i < (await boxes.count()); i++) await boxes.nth(i).click();
    await terms.click();
  }
  await expect(home).toBeVisible();
}

/**
 * Drag for react-beautiful-dnd. Positions come from the live locators' bounding boxes, not hard-coded
 * coordinates; moves in steps so rbd's mouse sensor passes its sloppy-click threshold.
 */
export async function rbdDrag(page: Page, source: import('@playwright/test').Locator, target: import('@playwright/test').Locator) {
  const s = await source.boundingBox();
  const t = await target.boundingBox();
  if (!s || !t) throw new Error('rbdDrag: source/target not visible');
  const sx = s.x + s.width / 2, sy = s.y + s.height / 2;
  const tx = t.x + t.width / 2, ty = t.y + Math.min(t.height / 2, 60);
  await page.mouse.move(sx, sy);
  await page.mouse.down();
  await page.mouse.move(sx + 10, sy + 10, { steps: 5 });
  await page.mouse.move(tx, ty, { steps: 25 });
  await page.mouse.up();
}

/** API seeding helpers (Given-steps only; the When/Then of each case still run through the real UI). */
export async function seedBoardWithCardAndAttachment(api: PlankaApi, request: APIRequestContext, label: string) {
  const token = (api as unknown as { token: string }).token;
  const h = { Authorization: `Bearer ${token}` };
  const post = async (path: string, data: object) => {
    const r = await request.post(path, { headers: h, data });
    expect(r.ok(), `POST ${path} -> ${r.status()}`).toBeTruthy();
    return (await r.json()).item;
  };
  const project = await post('/api/projects', { type: 'private', name: `${label} 專案` });
  const board = await post(`/api/projects/${project.id}/boards`, { name: `${label} 看板`, position: 65536 });
  const list = await post(`/api/boards/${board.id}/lists`, { type: 'active', name: `${label} 清單`, position: 65536 });
  const card = await post(`/api/lists/${list.id}/cards`, { type: 'project', name: `${label} 卡片`, position: 65536 });
  const r = await request.post(`/api/cards/${card.id}/attachments`, {
    headers: h, multipart: { type: 'file', name: `${label}.txt`, file: { name: `${label}.txt`, mimeType: 'text/plain', buffer: Buffer.from(`${label}\n`) } },
  });
  expect(r.ok(), `attachment upload -> ${r.status()}`).toBeTruthy();
  return { project, board, list, card, attachmentName: `${label}.txt` };
}
