// PM6-4 Insights 專案選單：載入失敗可重試、跨頁的專案可選、鍵盤操作 (PM-6 畫面「專案篩選（多選）」; README UX 規則 1、5;
// FIX-W6 / PM-R6 #3, #4, #7; extension case, not in the frozen catalog: dev regression).
// Given 測試攔截 GET /projects：第一次回 503；之後分兩頁回 201 個專案（第一頁 200 個與 next_cursor，第二頁 1 個）；GET /insights 回固定資料
// When 打開專案選單
// Then 選單顯示錯誤與「重試」，不是永遠「載入中」；按「重試」後出現 201 個選項，焦點留在選單裡
// When 只勾第 201 個專案，再加勾第 1 個
// Then 網址先只帶第 201 個，再帶兩個
// When 用鍵盤：Tab 走過選項到選單外、Shift+Tab 回到選單、Esc
// Then 焦點離開選單時選單關閉；開著時按 Esc 關閉並把焦點還給「專案」按鈕
import type { Route } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { engineUrl, webLogin } from '../support/s1';

const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const project = (i: number) => ({ id: id(i), name: `PM6-4 專案 ${String(i).padStart(3, '0')}`, counts: {}, last_updated: '2026-12-01T00:00:00Z' });
const PAGE1 = { items: Array.from({ length: 200 }, (_, i) => project(i + 1)), next_cursor: 'page-2', snapshot_version: 0 };
const PAGE2 = { items: [project(201)], next_cursor: null, snapshot_version: 0 };
const EMPTY = {
  range: { from: '2026-12-17T00:00:00Z', to: '2026-12-24T00:00:00Z' },
  summary: { done: 0, lead_time_median_s: null, first_pass_rate: null, avg_dev_attempts: null, ci_failure_rate: null },
  stages: ['planning', 'queued', 'dev', 'check', 'merge', 'done'].map((stage) => ({ stage, label: stage, median_s: null, samples: 0 })),
  agents: [], waiting_on_people: { approval_median_s: null, merge_approval_median_s: null, question_answer_median_s: null },
};
const json = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

test('PM6-4 | Insights 專案選單：失敗重試、第 201 個專案、鍵盤', {
  annotation: [{ type: 'case_id', description: 'PM6-4' }, { type: 'requirement_id', description: 'PM6-R9' }],
}, async ({ page, consoleGuard }) => {
  test.setTimeout(120_000);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 503/, 'the test answers GET /projects with 503 on purpose');

  let projectsFail = true;
  await page.route(/\/api\/v1\/projects(\?.*)?$/, (route) => {
    if (projectsFail) return json(route, 503, { code: 'unavailable', message: 'test: injected failure' });
    return json(route, 200, new URL(route.request().url()).searchParams.get('cursor') === 'page-2' ? PAGE2 : PAGE1);
  });
  await page.route('**/api/v1/insights?**', (route) => json(route, 200, EMPTY));

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/insights?days=7`);
  const trigger = page.getByTestId('insights-project-filter');
  const menu = page.getByTestId('insights-project-menu');
  const option = (i: number) => page.locator(`[data-testid=insights-project-option][data-project-id="${id(i)}"]`);

  // #3: the options failed to load -> an error and a retry inside the menu, not「載入中」forever
  await trigger.click();
  const err = menu.getByTestId('insights-project-error');
  await expect(err).toBeVisible();
  await expect(menu).not.toContainText('載入中');
  projectsFail = false;
  await err.getByTestId('insights-project-retry').click();
  await expect(page.getByTestId('insights-project-option')).toHaveCount(201);              // #4: both pages are read
  await expect(menu.getByTestId('insights-project-error')).toHaveCount(0);
  expect(await menu.evaluate((m) => m.contains(document.activeElement)), 'focus stays in the menu after the retry').toBe(true);

  // #4: the 201st project can be chosen alone, then together with the 1st
  await option(201).check();
  await expect(page).toHaveURL(new RegExp(`[?&]project_id=${id(201)}(&|$)`));
  await expect(trigger).toContainText('PM6-4 專案 201');
  await option(1).check();
  await expect.poll(() => new URL(page.url()).searchParams.getAll('project_id').sort()).toEqual([id(1), id(201)].sort());
  await expect(option(201)).toBeChecked();

  // #7: Shift+Tab from the first option reaches the trigger (still inside the widget: the menu stays open), Esc closes and
  // gives focus back to the trigger
  await option(1).focus();
  await page.keyboard.press('Shift+Tab');
  await expect(trigger).toBeFocused();
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');

  // #7: Tab past the last item leaves the widget: the menu closes, so Esc is never stranded
  await trigger.press('Enter');
  await expect(menu).toBeVisible();
  await menu.getByTestId('insights-project-clear').focus();                                 // the last focusable item of the menu
  await page.keyboard.press('Tab');
  await expect(menu, 'focus left the widget: the menu closes').toHaveCount(0);
  await expect(page.getByTestId('insights-days-7')).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
});
