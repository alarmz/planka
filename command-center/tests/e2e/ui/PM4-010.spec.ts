// PM4-010 在自己的 view 上清掉最後一個條件 (PM-4 R3, R13; review PM-RX2 #2 → FIX-X2; extension case, not in the frozen
// catalog: dev regression).
// Given operator 有一個自己的 view，只存了「狀態＝草稿」；專案有一個草稿任務
// When 點這個 view，按「清除全部」；重新整理；按「更新檢視」；
//      另外直接打開 /tasks?view=<id>&layout=list（明寫預設值的連結）
// Then 清除後仍在這個 view 上：網址保留 view=<id>（並明寫 layout=list）、名稱旁有「已修改」、有「更新檢視」，
//      清單沒有草稿篩選；重新整理後相同（不會把草稿補回來）；更新後 view 存的是空條件、「已修改」消失；
//      明寫預設值的連結完全依網址（預設畫面），不會被補成 view 存的條件
import { test, expect, checkpoint } from '../support/fixtures';
import { brief, draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import type { Page } from '@playwright/test';

type View = { id: string; name: string; query: string };
const item = (page: Page, id: string) => page.locator(`[data-testid="view-item"][data-view-id="${id}"]`);
const stateChip = (page: Page) => page.locator('[data-testid="filter-chip"][data-field="state"]');

test('PM4-010 | 清掉最後一個條件：仍在這個 view 上，可以更新成空條件', {
  annotation: [{ type: 'case_id', description: 'PM4-010' }, { type: 'requirement_id', description: 'PM4-R3' },
    { type: 'requirement_id', description: 'PM4-R13' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const label = `PM4-010-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  await draftTask(op, seeded.projectId, `${label} 任務`);
  const made = await op.post<View>('/views', { name: label, query: 'state=DRAFT' });
  expect(made.status, `create view: HTTP ${made.status} ${brief(made.body)}`).toBe(201);
  const id = made.body.id;
  const stored = async () => (await op.ok<{ items: View[] }>('/views')).items.find((v) => v.id === id);
  const onDefaultScreenOfTheView = async (why: string) => {
    const p = new URL(page.url()).searchParams;
    expect(p.get('view'), `${why}: still on the view`).toBe(id);
    expect(p.getAll('state'), `${why}: the filter is gone from the address`).toEqual([]);
    await expect(stateChip(page), why).toHaveCount(0);
    await expect(item(page, id), why).toHaveAttribute('data-active', 'true');
    await expect(page.getByTestId('view-modified'), why).toBeVisible();
    await expect(page.getByTestId('view-update'), why).toBeVisible();
    await expect(page.getByTestId('tasks-total'), why).toBeVisible();
  };
  try {
    await webLogin(page, 'operator');
    await page.goto(`${engineUrl()}/tasks`);
    await item(page, id).getByTestId('view-link').click();
    await expect(page).toHaveURL(/[?&]state=DRAFT(&|$)/);
    await expect(stateChip(page)).toBeVisible();
    await expect(page.getByTestId('view-modified')).toHaveCount(0);

    // 清除全部
    await page.getByTestId('filter-clear').click();
    await expect(stateChip(page)).toHaveCount(0);
    await onDefaultScreenOfTheView('after 清除全部');
    await checkpoint(page, info, '01-cleared');
    await page.waitForTimeout(1500); // nothing puts the stored filter back
    await onDefaultScreenOfTheView('a moment later');

    await page.reload();
    await onDefaultScreenOfTheView('after a reload');

    // 上一頁回到帶條件的畫面，下一頁回到清掉的畫面
    await page.goBack();
    await expect(page).toHaveURL(/[?&]state=DRAFT(&|$)/);
    await expect(stateChip(page)).toBeVisible();
    await expect(page.getByTestId('view-modified')).toHaveCount(0);
    await page.goForward();
    await onDefaultScreenOfTheView('forward again');

    // 更新成空條件
    await page.getByTestId('view-update').click();
    await expect(page.getByTestId('view-modified')).toHaveCount(0);
    await expect(page.getByTestId('view-update')).toHaveCount(0);
    expect((await stored())?.query, 'the view now stores the default screen').toBe('');
    await expect(item(page, id)).toHaveAttribute('data-active', 'true');
    await expect(stateChip(page)).toHaveCount(0);
    await page.reload();
    await expect(item(page, id)).toHaveAttribute('data-active', 'true');
    await expect(stateChip(page)).toHaveCount(0);
    await expect(page.getByTestId('view-modified')).toHaveCount(0);
    await checkpoint(page, info, '02-updated-to-empty');

    // 明寫預設值的連結：完全依網址
    const again = await op.call<View>('PATCH', `/views/${id}`, { data: { query: 'state=DRAFT' } });
    expect(again.status, `restore the stored filter: HTTP ${again.status} ${brief(again.body)}`).toBe(200);
    await page.goto(`${engineUrl()}/tasks?view=${id}&layout=list`);
    await expect(item(page, id)).toHaveAttribute('data-active', 'true');
    await expect(page.getByTestId('view-modified'), 'the default screen is not what the view stores').toBeVisible();
    await page.waitForTimeout(1500);
    expect(new URL(page.url()).searchParams.getAll('state'), 'the stored filter is not added to a written address').toEqual([]);
    await expect(stateChip(page)).toHaveCount(0);
  } finally {
    await op.call('DELETE', `/views/${id}`);
  }
});
