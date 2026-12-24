// PM4-004 owner 把 view 共用給專案，同專案的 operator 看得到、可以套用、不能改 (PM-4 R4; extension case, not in the frozen
// catalog: dev regression).
// Given 專案 A 與專案 B 各有草稿任務；owner 帳號是 A 的 owner，operator 帳號在兩個專案都是 operator
// When owner 在任務頁篩選「狀態＝草稿」，按「儲存檢視」，在「共用給專案」選專案 A 後儲存；operator 登入後打開任務頁，
//      在「專案共用」點這個 view，並打開它的「⋯」選單
// Then 儲存對話框的「共用給專案」只列出 owner 當 owner 的專案；operator 在「專案共用」看得到它（後面有專案 A 的名稱）；
//      選單沒有重新命名與刪除；套用後網址只有專案 A、畫面上只有專案 A 的任務，而且不算「已修改」
import { test, expect, checkpoint } from '../support/fixtures';
import { brief, draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { grant } from '../support/s3';
import { request as pwRequest, type Page } from '@playwright/test';

type View = { id: string; name: string; project_id: string | null; project_name: string | null; query: string; can_edit: boolean };
const item = (page: Page, id: string) => page.locator(`[data-testid="view-item"][data-view-id="${id}"]`);

test('PM4-004 | 專案共用的 view：owner 建立，同專案的 operator 可套用、不能改名或刪除', {
  annotation: [{ type: 'case_id', description: 'PM4-004' }, { type: 'requirement_id', description: 'PM4-R4' }],
}, async ({ page, request, browser }, info) => {
  test.setTimeout(240_000);
  const label = `PM4-004-${Date.now()}`;
  const A = await seedBoard(request, `${label}-A`);
  const B = await seedBoard(request, `${label}-B`);
  grant('owner', A.projectId);
  const op = await engineLogin(request, 'operator');
  const owner = await engineLogin(await pwRequest.newContext(), 'owner');
  const inA = [await draftTask(op, A.projectId, `${label} A一`), await draftTask(op, A.projectId, `${label} A二`)].map((t) => t.id);
  const inB = (await draftTask(op, B.projectId, `${label} B一`)).id;
  let viewId: string | undefined;
  try {
    // owner 存成專案共用
    await webLogin(page, 'owner');
    await page.goto(`${engineUrl()}/tasks?state=DRAFT`);
    await expect(page.getByTestId('view-save')).toBeVisible();
    await page.getByTestId('view-save').click();
    await page.getByTestId('view-save-name').fill(label);
    const share = page.getByTestId('view-save-share');
    await expect(share, 'an owner of a project may share').toBeVisible();
    await expect(share, '「只有我」 is the default').toHaveValue('');
    const choices = await share.locator('option').evaluateAll((els) => els.map((e) => (e as HTMLOptionElement).value));
    expect(choices, 'the project the user owns is offered').toContain(A.projectId);
    expect(choices, 'a project the user does not own is not').not.toContain(B.projectId);
    await share.selectOption(A.projectId);
    await expect(page.getByTestId('view-save-note')).toBeVisible();
    await checkpoint(page, info, '01-owner-share-dialog');
    await page.getByTestId('view-save-submit').click();
    await expect(page.getByTestId('view-save-dialog')).toHaveCount(0);
    const stored = (await owner.ok<{ items: View[] }>('/views')).items.find((v) => v.name === label);
    expect(stored, 'the shared view is stored').toBeTruthy();
    viewId = stored!.id;
    expect(stored!.project_id).toBe(A.projectId);
    expect(new URLSearchParams(stored!.query).has('project_id'), `a shared view names no project in its query: ${stored!.query}`).toBe(false);
    await expect(item(page, viewId)).toHaveAttribute('data-kind', 'shared');
    await expect(item(page, viewId)).toHaveAttribute('data-active', 'true');
    // the owner may change it
    await item(page, viewId).getByTestId('view-menu').click();
    await expect(page.getByTestId('view-rename')).toBeVisible();
    await expect(page.getByTestId('view-delete')).toBeVisible();
    await page.keyboard.press('Escape');

    // 同專案的 operator
    const ctx = await browser.newContext();
    const opPage = await ctx.newPage();
    try {
      await webLogin(opPage, 'operator');
      await opPage.goto(`${engineUrl()}/tasks`);
      const mine = item(opPage, viewId);
      await expect(mine).toBeVisible();
      await expect(mine).toHaveAttribute('data-kind', 'shared');
      expect(await mine.evaluate((el) => el.closest('[data-testid="view-section"]')?.getAttribute('data-section')), 'listed under 專案共用').toBe('shared');
      await expect(mine.getByTestId('view-link')).toContainText(label);
      await expect(mine.getByTestId('view-project'), 'the project name follows the view').toContainText(`${label}-A`);
      await mine.getByTestId('view-menu').click();
      await expect(opPage.getByTestId('view-copy-link')).toBeVisible();
      await expect(opPage.getByTestId('view-rename'), 'not the owner: no rename').toHaveCount(0);
      await expect(opPage.getByTestId('view-delete'), 'not the owner: no delete').toHaveCount(0);
      await checkpoint(opPage, info, '02-operator-menu');
      await opPage.keyboard.press('Escape');

      // 套用：只有專案 A 的任務
      await mine.getByTestId('view-link').click();
      await expect(mine).toHaveAttribute('data-active', 'true');
      const p = new URL(opPage.url()).searchParams;
      expect(p.getAll('project_id'), 'applied to its own project only').toEqual([A.projectId]);
      expect(p.getAll('state')).toEqual(['DRAFT']);
      await expect(opPage.getByTestId('task-row')).toHaveCount(inA.length);
      const shown = await opPage.getByTestId('task-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-task-id')!));
      expect([...shown].sort(), `only tasks of project A: ${brief(shown)}`).toEqual([...inA].sort());
      expect(shown, 'the task of project B is not shown').not.toContain(inB);
      await expect(opPage.getByTestId('view-modified')).toHaveCount(0);
      await expect(opPage.getByTestId('view-update'), 'nothing to update for a non-owner').toHaveCount(0);
      await checkpoint(opPage, info, '03-operator-applied');
    } finally {
      await ctx.close();
    }
  } finally {
    if (viewId) await owner.call('DELETE', `/views/${viewId}`);
  }
});
