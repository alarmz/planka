// Given 總覽有不同健康度、更新時間的專案，其中一個有需處理任務
// When 開啟總覽，滑鼠移到健康度標記，再以鍵盤聚焦
// Then 落後優先，同級最近更新優先，原因與下一個里程碑可見
import { test, expect } from '../support/fixtures';
import { engineUrl, seedBoard, webLogin } from '../support/s1';

test('PM7-201 | 總覽健康度與下一個里程碑', {
  annotation: [{ type: 'case_id', description: 'PM7-201' }, { type: 'requirement_id', description: 'PM7-R8' }],
}, async ({ page, request }) => {
  await seedBoard(request, `PM7-201-${Date.now()}`);
  await webLogin(page, 'operator');
  await page.setViewportSize({ width: 1024, height: 800 });
  await page.route(/\/api\/v1\/dashboard(\?|$)/, async route => {
    const response = await route.fetch();
    const body = await response.json();
    const projects = ['inactive', 'on_track', 'off_track', 'at_risk', 'off_track'].map((health, i) => ({
      ...body.projects[0], id: String(i), name: `專案${i}`, health, last_updated: `2026-01-0${i + 1}T00:00:00Z`,
      counts: i === 4 ? { NEEDS_ATTENTION: 2 } : {}, health_reasons: i === 4 ? ['2 個任務需處理'] : [],
      next_milestone: i === 4 ? { name: 'Beta', target_date: '2030-01-01', done: 3, total: 5 } : null,
    }));
    await route.fulfill({ response, json: { ...body, projects } });
  });
  await page.goto(`${engineUrl()}/`);
  const rows = page.getByTestId('dashboard-project');
  await expect(rows.locator('td:first-child strong')).toHaveText(['專案4', '專案2', '專案3', '專案1', '專案0']);
  // FIX-X3 待確認 1：表頭內圓角須貼合卡片，提示仍可超出表格。
  const table = page.locator('table').first();
  await expect(table).toHaveCSS('overflow', 'visible');
  for (const side of ['left', 'right'] as const) {
    const radius = `border-top-${side}-radius`;
    const inner = await table.evaluate((el, prop) => {
      const style = getComputedStyle(el);
      return parseFloat(style.getPropertyValue(prop)) - parseFloat(style.borderTopWidth);
    }, radius);
    expect(inner).toBeGreaterThan(0);
    const headers = table.locator('thead th');
    await expect(side === 'left' ? headers.first() : headers.last()).toHaveCSS(radius, `${inner}px`);
  }
  const badge = rows.first().getByTestId('health-badge');
  await expect(badge).toContainText('落後');
  await badge.hover();
  await expect(badge.getByRole('tooltip')).toHaveText('2 個任務需處理');
  await page.mouse.move(0, 0);
  await badge.focus();
  await expect(badge.getByRole('tooltip')).toBeVisible();
  const next = rows.first().getByTestId('next-milestone');
  for (const text of ['Beta', '2030-01-01', '3/5']) await expect(next).toContainText(text);
  await expect(next.locator('progress')).toHaveAttribute('value', '3');
  await expect(rows.last().getByTestId('next-milestone')).toHaveText('—');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1024);
});
