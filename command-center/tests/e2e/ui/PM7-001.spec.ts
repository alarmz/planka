// PM7-001 里程碑頁籤：新增、改日期、刪除各走一次；逾期顯示「逾期 N 天」 (PM7-R9，並涵蓋 PM7-R13 在里程碑頁上的部分；
// extension case, not in the frozen catalog: dev regression).
// Given 一個專案，operator 有 operator 權限，專案裡有一個已核准的任務，還沒有里程碑
// When operator 打開「里程碑」頁籤，新增一個里程碑（名稱＋未來的日期）；把任務歸到這個里程碑；把日期改成三天前；
//      再新增同名的里程碑；按「刪除」先取消、再確認
// Then 新增後清單多一列，名稱連到帶該里程碑篩選的任務頁；任務歸入後進度顯示「完成 0／共 1」；
//      日期改成過去後該列顯示「逾期 N 天」，健康度顯示「落後」（色點＋文字）並列出原因；同名會被拒絕並說明；
//      刪除前會說明「任務不會被刪除，只會變成沒有里程碑」，確認後該列消失，任務還在但沒有里程碑
import { test, expect, checkpoint } from '../support/fixtures';
import type { Locator, Page } from '@playwright/test';
import { approvedTask, engineLogin, engineUrl, seedBoard, webLogin, brief } from '../support/s1';

type Listing = { health: string; health_reasons: string[]; items: { id: string; name: string; target_date: string | null; done: number;
  total: number; overdue: boolean; overdue_days: number }[] };
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const HEALTH_VAR: Record<string, string> = { on_track: '--ok', at_risk: '--warn', off_track: '--bad', inactive: '--muted' };
/** The dot's real background and the palette colour it must have (PM7-R13; FIX-W8#8: "not the ok colour" also passes when the
 *  background is missing altogether). */
const dotColours = (badge: Locator, cssVar: string) => badge.locator('.health-dot').evaluate((el, name) => {
  const probe = document.createElement('span');
  probe.style.color = `var(${name})`;
  document.body.appendChild(probe);
  const want = getComputedStyle(probe).color;
  probe.remove();
  return [getComputedStyle(el).backgroundColor, want];
}, cssVar);
const pageOverflow = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test('PM7-001 | 里程碑的新增、改日期、刪除與逾期', {
  annotation: [{ type: 'case_id', description: 'PM7-001' }, { type: 'requirement_id', description: 'PM7-R9' },
    { type: 'requirement_id', description: 'PM7-R13' }],
}, async ({ page, request, consoleGuard }, info) => {
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 409/, 'the duplicate name under test is answered 409');
  const seeded = await seedBoard(request, `PM7-001-${Date.now()}`);
  const op = await engineLogin(request, 'operator');
  const task = await approvedTask(op, seeded.projectId, 'PM7-001 任務');
  const listing = () => op.ok<Listing>(`/projects/${seeded.projectId}/milestones`);

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/projects/${seeded.projectId}/milestones`);
  await expect(page.getByTestId('milestones-page')).toBeVisible();
  await expect(page.getByTestId('project-tab-milestones'), 'the tab row marks this page').toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('milestones-empty')).toContainText('還沒有里程碑');
  await expect(page.getByTestId('health-badge'), 'health is said in words').not.toHaveText('');

  // 新增
  const future = day(30);
  await page.getByTestId('milestone-add-name').fill('v1 上線');
  await page.getByTestId('milestone-add-date').fill(future);
  await page.getByTestId('milestone-add-submit').click();
  const row = page.getByTestId('milestone-row');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('v1 上線');
  await expect(row.getByTestId('milestone-date')).toContainText(future);
  await expect(row).toHaveAttribute('data-overdue', 'false');
  await expect(page.getByTestId('milestone-add-name'), 'the form is cleared for the next one').toHaveValue('');
  const m = (await listing()).items[0];
  expect(m).toMatchObject({ name: 'v1 上線', target_date: future });
  await expect(row.getByTestId('milestone-tasks-link'), 'links to the task page filtered to this milestone')
    .toHaveAttribute('href', `/tasks?milestone_id=${m.id}&project_id=${seeded.projectId}`);

  // 任務歸入里程碑後，進度數字跟著變（清單每 5 秒更新）
  const put = await op.call('PUT', `/tasks/${task.id}/milestone`, { data: { milestone_id: m.id }, idempotent: true });
  expect(put.status, `assign the task: HTTP ${put.status} ${brief(put.body)}`).toBe(200);
  await expect(row.getByTestId('milestone-progress')).toContainText('完成 0／共 1');

  // 同名：被拒絕並說明
  await page.getByTestId('milestone-add-name').fill('v1 上線');
  await page.getByTestId('milestone-add-submit').click();
  await expect(page.getByTestId('milestone-add-error')).toContainText('同名');
  await expect(row).toHaveCount(1);
  await page.getByTestId('milestone-add-name').fill('');

  // 改日期 → 逾期 N 天，健康度落後（色點＋文字）並列出原因
  const past = day(-3);
  const patches: string[] = []; // every PATCH the page sends: opening the form must not save anything by itself
  page.on('request', (r) => { if (r.method() === 'PATCH') patches.push(r.url()); });
  await row.getByTestId('milestone-edit').click();
  await expect(row.getByTestId('milestone-edit-name')).toBeFocused();
  await expect(row.getByTestId('milestone-edit-name')).toHaveValue('v1 上線');
  await row.getByTestId('milestone-edit-date').fill(past);
  // The list is refreshed every 5 seconds: the row stays open with what was typed, and nothing is sent before 儲存.
  await page.waitForResponse((r) => r.request().method() === 'GET' && r.url().endsWith(`/projects/${seeded.projectId}/milestones`));
  await expect(row, 'still being edited after a refresh of the list').toHaveAttribute('data-mode', 'edit');
  await expect(row.getByTestId('milestone-edit-date'), 'the typed date survives the refresh').toHaveValue(past);
  expect(patches, 'opening the form and typing sent nothing').toEqual([]);
  await page.setViewportSize({ width: 1024, height: 900 }); // FIX-W8#8: the width rule with a row being edited
  expect(await pageOverflow(page), 'no horizontal page scroll @1024 while editing a row').toBeLessThanOrEqual(0);
  await page.setViewportSize({ width: 1440, height: 900 });
  await row.getByTestId('milestone-edit-save').click();
  await expect(row).toHaveAttribute('data-overdue', 'true');
  expect(patches, 'one save, one request').toHaveLength(1);
  const after = await listing();
  expect(after.items[0].target_date, 'the date that was picked is the date that was saved').toBe(past);
  expect(after.items[0].name, 'the name was not touched').toBe('v1 上線');
  await expect(row.getByTestId('milestone-date')).toContainText(past);
  expect(after.items[0].overdue).toBe(true);
  expect(after.items[0].overdue_days).toBeGreaterThanOrEqual(1);
  await expect(row.getByTestId('milestone-overdue')).toHaveText(`逾期 ${after.items[0].overdue_days} 天`);
  expect(after.health).toBe('off_track');
  const badge = page.getByTestId('project-health').getByTestId('health-badge');
  await expect(badge).toHaveAttribute('data-health', 'off_track');
  await expect(badge, 'PM7-R13: the word, not only the colour').toHaveText('落後');
  await expect(badge.locator('.health-dot'), 'PM7-R13: and the coloured dot').toBeVisible();
  const [dot, want] = await dotColours(badge, HEALTH_VAR.off_track);
  const [, okColour] = await dotColours(badge, HEALTH_VAR.on_track);
  expect(dot, 'off track is not shown in the "ok" colour').not.toBe(okColour);
  expect(dot, 'PM7-R13: the dot is filled with the palette colour for 落後').toBe(want);
  await expect(page.getByTestId('health-reason').first(), 'the reasons are listed').toBeVisible();
  expect(await page.getByTestId('health-reason').allInnerTexts()).toEqual(after.health_reasons);
  await checkpoint(page, info, '01-overdue');

  // 刪除：先說明，Esc 取消後焦點回到「刪除」；再按一次並確認
  await row.getByTestId('milestone-delete').click();
  await expect(row.getByTestId('milestone-delete-confirm')).toContainText('任務不會被刪除，只會變成沒有里程碑');
  await expect(row.getByTestId('milestone-delete-no')).toBeFocused();
  await page.setViewportSize({ width: 1024, height: 900 }); // FIX-W8#8: the width rule with data and the prompt open
  expect(await pageOverflow(page), 'no horizontal page scroll @1024 with the delete prompt open').toBeLessThanOrEqual(0);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.keyboard.press('Escape');
  await expect(row.getByTestId('milestone-delete-confirm')).toHaveCount(0);
  await expect(row.getByTestId('milestone-delete'), 'focus returns to the button that opened the prompt').toBeFocused();
  await expect(row).toHaveCount(1);
  await page.keyboard.press('Enter'); // keyboard: the focused 刪除 button opens the prompt again
  await row.getByTestId('milestone-delete-yes').click();
  await expect(row).toHaveCount(0);
  await expect(page.getByTestId('milestones-empty')).toBeVisible();
  expect((await listing()).items).toEqual([]);
  const t = await op.task(task.id);
  expect(t.milestone_id ?? null, 'the task is kept, without a milestone').toBeNull();
  expect(t.state).toBe(task.state);

  // 1024px 不出現整頁橫向捲動
  await page.setViewportSize({ width: 1024, height: 900 });
  expect(await pageOverflow(page), 'no horizontal page scroll @1024').toBeLessThanOrEqual(0);
});
