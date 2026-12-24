// PM4-006 「複製連結」的網址在另一個分頁打開是同一個 view；重新命名 (PM-4 R8; extension case, not in the frozen catalog:
// dev regression).
// Given operator 有一個自己的 view（專案＝這個專案、狀態＝草稿、依優先度分組），專案有兩個草稿任務
// When 在它的「⋯」選單按「複製連結」，把得到的網址在另一個分頁打開；之後在選單按「重新命名」改名
// Then 畫面顯示「已複製連結」，連結是 /tasks?view=<id>；另一個分頁打開後是同一個 view（左側標示為目前的 view、
//      篩選與分組相同、同樣的兩個任務、沒有「已修改」），而且按「上一頁」不會回到只有 view=<id> 的網址；
//      改名後清單與伺服器都是新的名稱，同一條連結仍然打開它
import { test, expect, checkpoint } from '../support/fixtures';
import { brief, draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import type { Page } from '@playwright/test';

type View = { id: string; name: string };
const item = (page: Page, id: string) => page.locator(`[data-testid="view-item"][data-view-id="${id}"]`);

test('PM4-006 | 複製連結：在另一個分頁打開是同一個 view', {
  annotation: [{ type: 'case_id', description: 'PM4-006' }, { type: 'requirement_id', description: 'PM4-R8' }],
}, async ({ page, request, context }, info) => {
  test.setTimeout(180_000);
  const label = `PM4-006-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const tasks = [await draftTask(op, seeded.projectId, `${label} 任務一`), await draftTask(op, seeded.projectId, `${label} 任務二`)].map((t) => t.id);
  const made = await op.post<View>('/views', { name: label, query: `project_id=${seeded.projectId}&state=DRAFT&group=priority` });
  expect(made.status, `create view: HTTP ${made.status} ${brief(made.body)}`).toBe(201);
  const id = made.body.id;
  try {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => undefined); // not every browser has them
    await webLogin(page, 'operator');
    await page.goto(`${engineUrl()}/tasks`);
    await item(page, id).getByTestId('view-menu').click();
    await page.getByTestId('view-copy-link').click();
    const note = page.getByTestId('view-copied');
    await expect(note).toBeVisible();
    const link = await note.getAttribute('data-link');
    expect(link, 'the link carries only the view').toBe(`${engineUrl()}/tasks?view=${id}`);
    if ((await note.getAttribute('data-ok')) === 'true') {
      await expect(note).toContainText('已複製連結');
      const clip = await page.evaluate(() => (window.isSecureContext ? navigator.clipboard.readText() : null)).catch(() => null);
      if (clip !== null) expect(clip, 'what is on the clipboard').toBe(link);
    } else {
      await expect(note, 'no clipboard here: the link is shown to copy by hand').toContainText(link!);
    }
    await checkpoint(page, info, '01-copied');

    // 另一個分頁
    const tab = await context.newPage();
    await tab.goto(`${engineUrl()}/`); // one entry before the link, so 「上一頁」 has somewhere to go
    await tab.goto(link!);
    await expect(item(tab, id)).toHaveAttribute('data-active', 'true');
    const p = new URL(tab.url()).searchParams;
    expect(p.get('view')).toBe(id);
    expect(p.getAll('project_id'), 'the view’s conditions are in the address').toEqual([seeded.projectId]);
    expect(p.getAll('state')).toEqual(['DRAFT']);
    expect(p.get('group')).toBe('priority');
    await expect(tab.getByTestId('tasks-group')).toHaveValue('priority');
    await expect(tab.getByTestId('task-row')).toHaveCount(2);
    expect((await tab.getByTestId('task-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-task-id')!))).sort()).toEqual([...tasks].sort());
    await expect(tab.getByTestId('view-modified')).toHaveCount(0);
    await expect(tab.getByTestId('view-missing')).toHaveCount(0);
    await checkpoint(tab, info, '02-other-tab');
    await tab.goBack();
    await expect(tab, 'the short link was replaced, not added to the history').not.toHaveURL(/\/tasks/);

    // 重新命名；同一條連結仍然有效
    await item(page, id).getByTestId('view-menu').click();
    await page.getByTestId('view-rename').click();
    await expect(page.getByTestId('view-rename-name')).toHaveValue(label);
    await page.getByTestId('view-rename-name').fill(`${label} 新`);
    await page.getByTestId('view-rename-submit').click();
    await expect(page.getByTestId('view-rename-dialog')).toHaveCount(0);
    await expect(item(page, id).getByTestId('view-link')).toContainText(`${label} 新`);
    expect((await op.ok<{ items: View[] }>('/views')).items.find((v) => v.id === id)?.name).toBe(`${label} 新`);
    await tab.goto(link!);
    await expect(item(tab, id)).toHaveAttribute('data-active', 'true');
    await expect(item(tab, id).getByTestId('view-link')).toContainText(`${label} 新`);
    await tab.close();
  } finally {
    await op.call('DELETE', `/views/${id}`);
  }
});
