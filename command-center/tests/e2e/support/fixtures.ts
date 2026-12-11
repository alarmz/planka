// Shared E2E fixtures (W8). Real app only: no route.fulfill of product APIs (SPEC §9.3).
import { test as base, expect, type Page, type APIRequestContext, type TestInfo } from '@playwright/test';

export const ADMIN = {
  email: process.env.CC_ADMIN_EMAIL ?? '',
  password: process.env.CC_ADMIN_PASSWORD ?? '',
};

/** Attach a named checkpoint screenshot (SPEC §9.3: every acceptance checkpoint). */
export async function checkpoint(page: Page, info: TestInfo, name: string) {
  await info.attach(`checkpoint-${name}`, { body: await page.screenshot(), contentType: 'image/png' });
}

/** Independent server-side API client (verifies persistence apart from what the UI shows). */
export class PlankaApi {
  constructor(private request: APIRequestContext, private token = '') {}
  static async login(request: APIRequestContext) {
    const api = new PlankaApi(request);
    let res = await request.post('/api/access-tokens', { data: { emailOrUsername: ADMIN.email, password: ADMIN.password } });
    if (res.status() === 403) {
      const body = await res.json();
      if (body.pendingToken) {
        const terms = await (await request.get('/api/terms')).json().catch(() => ({}));
        res = await request.post('/api/access-tokens/accept-terms', {
          data: { pendingToken: body.pendingToken, signature: terms?.item?.signature },
        });
      }
    }
    expect(res.ok(), `API login status ${res.status()}`).toBeTruthy();
    api.token = (await res.json()).item;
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

type Fixtures = { consoleErrors: string[] };

export const test = base.extend<Fixtures>({
  // Fail on unexpected console errors / page errors (SPEC §9.3).
  consoleErrors: [async ({ page }, use, info) => {
    const errors: string[] = [];
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    await use(errors);
    await info.attach('console-errors.json', { body: JSON.stringify(errors, null, 2), contentType: 'application/json' });
    expect(errors, 'unexpected browser console errors').toEqual([]);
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
