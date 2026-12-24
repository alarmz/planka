// PM4-001 儲存檢視後，點別的 view 再點回來是同一個畫面 (PM-4 R1; extension case, not in the frozen catalog: dev regression).
// Given 一個專案有三個草稿任務；operator 在任務頁
// When 篩選「專案＝這個專案、狀態＝草稿」、分組改成優先度、排序改成建立時間、切到看板，按「儲存檢視」輸入名稱後儲存；
//      再點內建的「進行中」，然後點回剛存的 view；最後重新整理
// Then 左側「我的」出現這個 view 且是目前的 view、沒有「已修改」；點別的 view 再點回來，網址上的篩選、分組、排序、
//      檢視方式都和儲存時相同，工具列顯示同樣的選擇；重新整理後仍相同。
//      看板一律依階段排列（PM-3 R6）：看板上的分組下拉停用並顯示「階段」，存下來的分組（優先度）留在網址，
//      切回清單才看得到——所以分組在清單檢視驗證（FIX-X2：PM-RX2 #3、整合者補充 1）
import { test, expect, checkpoint } from '../support/fixtures';
import { brief, draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import type { Page } from '@playwright/test';

type View = { id: string; name: string; project_id: string | null; query: string; can_edit: boolean };
const item = (page: Page, id: string) => page.locator(`[data-testid="view-item"][data-view-id="${id}"]`);
const params = (page: Page) => new URL(page.url()).searchParams;

test('PM4-001 | 儲存的 view：存下篩選、分組、排序與檢視方式，點回來畫面相同', {
  annotation: [{ type: 'case_id', description: 'PM4-001' }, { type: 'requirement_id', description: 'PM4-R1' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const label = `PM4-001-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  for (const n of ['一', '二', '三']) await draftTask(op, seeded.projectId, `${label} 任務${n}`);
  const created: string[] = [];
  try {
    await webLogin(page, 'operator');
    await page.goto(`${engineUrl()}/tasks?project_id=${seeded.projectId}`);
    await expect(page.getByTestId('task-row')).toHaveCount(3);
    await expect(page.getByTestId('view-sidebar')).toBeVisible();

    // 設定篩選、分組、排序、檢視方式
    await page.getByTestId('filter-menu').click();
    await page.locator('[data-testid="filter-field"][data-field="state"]').click();
    await page.locator('[data-testid="filter-option"][data-value="DRAFT"]').check();
    await page.keyboard.press('Escape');
    await page.getByTestId('tasks-group').selectOption('priority');
    await page.getByTestId('tasks-sort').selectOption('created_at');
    await page.getByTestId('tasks-layout-board').click();
    await expect(page).toHaveURL(/[?&]layout=board(&|$)/);
    const expectScreen = async (why: string) => {
      const p = params(page);
      expect(p.getAll('project_id'), `${why}: project`).toEqual([seeded.projectId]);
      expect(p.getAll('state'), `${why}: state`).toEqual(['DRAFT']);
      expect(p.get('group'), `${why}: group`).toBe('priority');
      expect(p.get('sort'), `${why}: sort`).toBe('created_at');
      expect(p.get('layout'), `${why}: layout`).toBe('board');
      // PM-3 R6: on the board the grouping control is off and says 階段; the stored grouping is the address's (checked above)
      await expect(page.getByTestId('tasks-group'), `${why}: the board is always by stage`).toBeDisabled();
      await expect(page.getByTestId('tasks-group'), why).toHaveValue('stage');
      await expect(page.getByTestId('tasks-sort'), why).toHaveValue('created_at');
      await expect(page.getByTestId('tasks-layout-board'), why).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('[data-testid="filter-chip"][data-field="state"]'), why).toContainText('草稿');
    };
    await expectScreen('before saving');

    // 儲存檢視
    await page.getByTestId('view-save').click();
    await expect(page.getByTestId('view-save-dialog')).toBeVisible();
    await page.getByTestId('view-save-name').fill(label);
    await checkpoint(page, info, '01-save-dialog');
    await page.getByTestId('view-save-submit').click();
    await expect(page.getByTestId('view-save-dialog')).toHaveCount(0);
    const views = await op.ok<{ items: View[] }>('/views');
    const saved = views.items.find((v) => v.name === label);
    expect(saved, `the view is stored: ${brief(views.items.map((v) => v.name))}`).toBeTruthy();
    created.push(saved!.id);
    expect(saved!.project_id, '「只有我」 is the default').toBeNull();
    await expect(item(page, saved!.id)).toHaveAttribute('data-kind', 'mine');
    await expect(item(page, saved!.id)).toHaveAttribute('data-active', 'true');
    await expect(item(page, saved!.id).getByTestId('view-link')).toContainText(label);
    expect(params(page).get('view'), 'the address says which view this is').toBe(saved!.id);
    await expect(page.getByTestId('view-modified')).toHaveCount(0);
    await expectScreen('right after saving');
    await checkpoint(page, info, '02-saved');

    // 點別的 view 再點回來
    await item(page, 'builtin-active').getByTestId('view-link').click();
    await expect(item(page, 'builtin-active')).toHaveAttribute('data-active', 'true');
    await expect(item(page, saved!.id)).toHaveAttribute('data-active', 'false');
    expect(params(page).getAll('project_id'), 'another view: its own conditions').toEqual([]);
    expect(params(page).get('layout')).toBeNull();
    await item(page, saved!.id).getByTestId('view-link').click();
    await expect(item(page, saved!.id)).toHaveAttribute('data-active', 'true');
    await expectScreen('back on the saved view');
    await expect(page.getByTestId('view-modified')).toHaveCount(0);

    await page.reload();
    await expect(item(page, saved!.id)).toHaveAttribute('data-active', 'true');
    await expectScreen('after a reload');
    await expect(page.getByTestId('view-modified')).toHaveCount(0);
    await checkpoint(page, info, '03-back-on-view');

    // 分組也存下來了：切回清單，分組是優先度，清單真的依優先度分組
    await page.getByTestId('tasks-layout-list').click();
    await expect(page.getByTestId('tasks-group')).toBeEnabled();
    await expect(page.getByTestId('tasks-group'), 'the grouping stored with the view').toHaveValue('priority');
    await expect(page.getByTestId('tasks-list')).toHaveAttribute('data-group', 'priority');
    await expect(page.getByTestId('task-group').first()).toBeVisible();
    await expect(page.getByTestId('task-row')).toHaveCount(3);
    expect(params(page).get('group')).toBe('priority');
    expect(params(page).get('sort')).toBe('created_at');
    expect(params(page).get('view'), 'still on the view').toBe(saved!.id);
    await expect(page.getByTestId('view-modified'), 'the list instead of the board is a change to the view').toBeVisible();
    await checkpoint(page, info, '04-list-grouped');
  } finally {
    for (const id of created) await op.call('DELETE', `/views/${id}`); // the account is shared by every run: 50 views at most
  }
});
