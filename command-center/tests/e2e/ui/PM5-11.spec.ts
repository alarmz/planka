// PM5-11 收件匣：更新把聚焦的那一列拿掉時，鍵盤焦點留在清單裡 (PM5-R13; FIX-W7 第 7 項; extension case, not in the frozen catalog:
// dev regression).
// Given 收件匣有四列（測試攔截 GET /me/inbox，才能決定哪一列在哪一次更新消失），鍵盤焦點在第二列
// When 別人處理掉第二列（下一次更新它消失）；之後焦點在最後一列時最後一列消失；之後不是焦點所在的列消失；最後全部消失
// Then 焦點移到補上那個位置的列（原本的下一列），再按 J 是往下一列而不是回到第一列；最後一列消失時焦點移到新的最後一列；
//      別的列消失時焦點不動；清單空了之後焦點在選中的類型按鈕上
import { test, expect, checkpoint } from '../support/fixtures';
import { engineUrl, webLogin } from '../support/s1';
import type { Page } from '@playwright/test';

type Item = { key: string; type: string; title: string; project_id: string | null; project_name: string | null; task_id: string | null;
  since: string; unread: boolean; link: string };
const item = (n: number): Item => ({ key: `release:00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, type: 'release',
  title: `PM5-11 項目 ${n}`, project_id: null, project_name: null, task_id: null,
  since: new Date(Date.UTC(2026, 11, 24) - n * 60_000).toISOString(), unread: false, link: '/inbox' });
const focusedKey = (page: Page) => page.evaluate(() => document.activeElement?.closest('[data-testid="inbox-row"]')?.getAttribute('data-key') ?? null);
const focusedTestId = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null);

test('PM5-11 | 收件匣：聚焦的列被更新拿掉後，焦點移到鄰列', {
  annotation: [{ type: 'case_id', description: 'PM5-11' }, { type: 'requirement_id', description: 'PM5-R13' }],
}, async ({ page }, info) => {
  test.setTimeout(180_000);
  const [a, b, c, d] = [item(1), item(2), item(3), item(4)];
  let now: Item[] = [a, b, c, d];
  await page.route((url) => url.pathname === '/api/v1/me/inbox', (route) => route.fulfill({ json: { items: now, unread_count: 0 } }));
  const row = (it: Item) => page.locator(`[data-testid="inbox-row"][data-key="${it.key}"]`);
  const gone = async (it: Item) => {
    now = now.filter((x) => x.key !== it.key);
    await expect(row(it), 'the next refresh takes the row away').toHaveCount(0, { timeout: 15_000 });
  };

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/inbox`);
  await expect(page.getByTestId('inbox-row')).toHaveCount(4);
  await page.keyboard.press('j');
  await page.keyboard.press('j');
  expect(await focusedKey(page), 'precondition: the second row has the focus').toBe(b.key);

  await gone(b);
  expect(await focusedKey(page), 'the row that took its place has the focus').toBe(c.key);
  await expect(page.locator('[data-testid="inbox-open"]:focus'), 'and shows it').not.toHaveCSS('outline-style', 'none');
  await page.keyboard.press('j');
  expect(await focusedKey(page), 'J goes on from there, not from the top').toBe(d.key);
  await checkpoint(page, info, '01-middle-row-gone');

  await gone(d);
  expect(await focusedKey(page), 'the last row is gone: the new last row').toBe(c.key);
  await page.keyboard.press('ArrowUp');
  expect(await focusedKey(page), '↑ still moves by rows instead of scrolling the page').toBe(a.key);

  await gone(c);
  expect(await focusedKey(page), 'a row without the focus disappears: the focus stays').toBe(a.key);

  await gone(a);
  await expect(page.getByTestId('inbox-empty')).toBeVisible();
  expect(await focusedTestId(page), 'no row left: the chosen type').toBe('inbox-filter-all');
});
