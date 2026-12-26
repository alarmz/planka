// PM4-003 在已存的 view 上改條件：「已修改」與「更新檢視」 (PM-4 R3; extension case, not in the frozen catalog: dev regression).
// Given operator 有一個自己的 view（專案＝這個專案、狀態＝草稿），專案有兩個草稿任務
// When 點這個 view，再加上篩選「優先度＝P2」；按「更新檢視」；重新整理
// Then 改了之後名稱旁出現「已修改」，並有「更新檢視」與「另存新檢視」；按更新後「已修改」消失、伺服器存的是新的條件；
//      重新整理後仍是新的條件、仍是這個 view、沒有「已修改」
import { test, expect, checkpoint } from '../support/fixtures';
import { brief, draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import type { Page } from '@playwright/test';

type View = { id: string; name: string; query: string };
const item = (page: Page, id: string) => page.locator(`[data-testid="view-item"][data-view-id="${id}"]`);

test('PM4-003 | 在已存的 view 上改篩選：已修改 → 更新檢視 → 重新整理仍是新的條件', {
  annotation: [{ type: 'case_id', description: 'PM4-003' }, { type: 'requirement_id', description: 'PM4-R3' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const label = `PM4-003-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  for (const n of ['一', '二']) await draftTask(op, seeded.projectId, `${label} 任務${n}`);
  const made = await op.post<View>('/views', { name: label, query: `project_id=${seeded.projectId}&state=DRAFT` });
  expect(made.status, `create view: HTTP ${made.status} ${brief(made.body)}`).toBe(201);
  const id = made.body.id;
  try {
    await webLogin(page, 'operator');
    await page.goto(`${engineUrl()}/tasks`);
    await item(page, id).getByTestId('view-link').click();
    await expect(item(page, id)).toHaveAttribute('data-active', 'true');
    await expect(page.getByTestId('task-row')).toHaveCount(2);
    await expect(page.getByTestId('view-modified'), 'as stored: not modified').toHaveCount(0);
    await expect(page.getByTestId('view-update')).toHaveCount(0);

    // 改篩選
    await page.getByTestId('filter-menu').click();
    await page.locator('[data-testid="filter-field"][data-field="priority"]').click();
    await page.locator('[data-testid="filter-option"][data-value="2"]').check();
    await page.keyboard.press('Escape');
    await expect(page).toHaveURL(/[?&]priority=2(&|$)/);
    expect(new URL(page.url()).searchParams.get('view'), 'still marked as coming from the view').toBe(id);
    await expect(page.getByTestId('view-modified')).toBeVisible();
    await expect(page.getByTestId('view-modified')).toHaveText('已修改');
    await expect(page.getByTestId('view-current')).toContainText(label);
    await expect(item(page, id).getByTestId('view-item-modified')).toBeVisible();
    await expect(page.getByTestId('view-update')).toHaveText('更新檢視');
    await expect(page.getByTestId('view-save-as')).toHaveText('另存新檢視');
    await checkpoint(page, info, '01-modified');

    // 更新
    await page.getByTestId('view-update').click();
    await expect(page.getByTestId('view-modified')).toHaveCount(0);
    await expect(page.getByTestId('view-update')).toHaveCount(0);
    const stored = (await op.ok<{ items: View[] }>('/views')).items.find((v) => v.id === id);
    const q = new URLSearchParams(stored?.query ?? '');
    expect(q.getAll('priority'), `stored query: ${stored?.query}`).toEqual(['2']);
    expect(q.getAll('state')).toEqual(['DRAFT']);
    expect(q.getAll('project_id')).toEqual([seeded.projectId]);
    expect(q.has('view'), 'the marker is not a condition').toBe(false);

    await page.reload();
    await expect(item(page, id)).toHaveAttribute('data-active', 'true');
    const p = new URL(page.url()).searchParams;
    expect(p.getAll('priority'), 'the new condition survives a reload').toEqual(['2']);
    expect(p.getAll('state')).toEqual(['DRAFT']);
    await expect(page.locator('[data-testid="filter-chip"][data-field="priority"]')).toContainText('P2');
    await expect(page.getByTestId('view-modified')).toHaveCount(0);
    await checkpoint(page, info, '02-updated');

    // 從別的 view 點回來：是新的條件
    await item(page, 'builtin-done').getByTestId('view-link').click();
    await item(page, id).getByTestId('view-link').click();
    await expect(page).toHaveURL(/[?&]priority=2(&|$)/);
    await expect(page.getByTestId('view-modified')).toHaveCount(0);
  } finally {
    await op.call('DELETE', `/views/${id}`);
  }
});
