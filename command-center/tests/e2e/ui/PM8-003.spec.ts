// PM8-003 指令選單只找得到看得到的東西 (PM-8 R3; ADR-0028 §9, README「權限」; extension case, not in the frozen catalog: dev regression).
// Given 一個只有 operator 有權限的專案與其中一個任務；owner 帳號沒有 repo_admin、viewer 帳號有 repo_admin
// When owner 按 Ctrl+K 搜尋「Repo」、搜尋那個專案與任務共有的字；viewer 搜尋「Repo」
// Then owner 找不到「Repo 設定」，也找不到那個專案與任務（顯示「找不到符合的項目」）；viewer 找得到「Repo 設定」
import { test, expect, checkpoint } from '../support/fixtures';
import { draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { makeRepoAdmin } from '../support/r4';
import { revoke } from '../support/s3';
import type { Page } from '@playwright/test';

const search = async (page: Page, text: string) => {
  await page.keyboard.press('Control+k');
  const input = page.getByTestId('palette-input');
  await expect(input).toBeFocused();
  await input.fill(text);
};

test('PM8-003 | 指令選單：權限', {
  annotation: [{ type: 'case_id', description: 'PM8-003' }, { type: 'requirement_id', description: 'PM8-R3' }],
}, async ({ page, browser, request }, info) => {
  test.setTimeout(240_000);
  const label = `PM8-003-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  revoke('owner', seeded.projectId); // seedBoard grants only the operator; make sure the owner user holds nothing here
  const op = await engineLogin(request, 'operator');
  await draftTask(op, seeded.projectId, `${label} 機密任務`);
  makeRepoAdmin(); // the viewer user is the repo_admin of the stack (r4.ts); the owner user is not
  const owner = await engineLogin(request, 'owner');
  expect((await owner.ok<{ roles: string[] }>('/me')).roles, 'precondition: owner is not repo_admin').not.toContain('repo_admin');

  await webLogin(page, 'owner');
  await page.goto(`${engineUrl()}/`);
  const searched = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/v1/tasks' && new URL(r.url()).searchParams.get('q') === 'Repo');
  await search(page, 'Repo');
  // the search has finished (every source answered) before the negative check: a count of 0 before the 200 ms debounce proves nothing
  await searched;
  await expect(page.getByTestId('palette-loading')).toHaveCount(0);
  await expect(page.getByTestId('palette-item').filter({ hasText: 'Repo 設定' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('palette')).toBeHidden();
  // FIX-X4: Ctrl+K right after Esc opens the menu again (it used to stay shut here: line 38 of the integrator's run)

  await search(page, label); // the project (seedBoard names it after the label) and the task both contain the label
  await expect(page.getByTestId('palette-empty')).toHaveText('找不到符合的項目');
  await expect(page.locator(`[data-testid="palette-item"][data-project-id="${seeded.projectId}"]`)).toHaveCount(0);
  await expect(page.locator('[data-testid="palette-item"][data-kind="task"]')).toHaveCount(0);
  await checkpoint(page, info, '01-owner-finds-nothing');

  const ctx = await browser.newContext();
  const viewerPage = await ctx.newPage();
  try {
    await webLogin(viewerPage, 'viewer');
    await viewerPage.goto(`${engineUrl()}/`);
    await search(viewerPage, 'Repo');
    await expect(viewerPage.getByTestId('palette-item').filter({ hasText: 'Repo 設定' })).toHaveAttribute('data-href', '/settings/repos');
    await checkpoint(viewerPage, info, '02-repo-admin-finds-repo-settings');
  } finally {
    await ctx.close();
  }
});
