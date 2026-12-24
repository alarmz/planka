// PM7-101 任務清單頁：依里程碑篩選、分組，並可顯示「里程碑」欄 (PM-7 R12 的畫面部分; ADR-0028 §8; extension case, not in the
// frozen catalog: dev regression).
// Given 一個專案有里程碑 v1 與 v2；四個任務：兩個屬於 v1、一個屬於 v2、一個沒有里程碑
// When operator 在任務頁把分組切到「里程碑」；用「＋篩選 → 里程碑」勾 v1，再多勾「沒有里程碑」；在「欄位」勾「里程碑」；
//      切到看板
// Then 分組：v1（2）、v2（1）、最後一組「沒有里程碑」（1），各組數字加起來等於總數；
//      篩選 v1：只剩 v1 的兩個任務、chip 是「里程碑：v1」、網址含 milestone_id；多勾「沒有里程碑」是「或」，共三個任務；
//      重新整理後畫面相同；「里程碑」欄顯示每個任務的里程碑名稱，沒有的顯示「—」；看板沿用同一個篩選
import { test, expect, checkpoint } from '../support/fixtures';
import { brief, draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import type { Page } from '@playwright/test';

type Group = { key: string; label: string; count: number };
type TaskList = { items: { id: string; milestone_id: string | null }[]; total: number; groups: Group[] };

const group = (page: Page, key: string) => page.locator(`[data-testid=task-group][data-group-key="${key}"]`);
const rowsOf = (page: Page, key: string) => page.locator('tbody', { has: group(page, key) }).getByTestId('task-row');
const groupKeys = (page: Page) => page.getByTestId('task-group').evaluateAll((els) => els.map((e) => e.getAttribute('data-group-key')!));
const row = (page: Page, id: string) => page.locator(`[data-testid=task-row][data-task-id="${id}"]`);
const rowIds = (page: Page) => page.getByTestId('task-row').evaluateAll((els) => els.map((e) => e.getAttribute('data-task-id')!).sort());

test('PM7-101 | 任務清單：依里程碑篩選與分組', {
  annotation: [{ type: 'case_id', description: 'PM7-101' }, { type: 'requirement_id', description: 'PM7-R12' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const label = `PM7-101-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const milestone = async (name: string) => {
    const r = await op.post<{ id: string }>(`/projects/${seeded.projectId}/milestones`, { name });
    expect(r.status, `create milestone: HTTP ${r.status} ${brief(r.body)}`).toBe(201);
    return r.body.id;
  };
  const assign = async (taskId: string, milestoneId: string) => {
    const r = await op.call('PUT', `/tasks/${taskId}/milestone`, { data: { milestone_id: milestoneId }, idempotent: true });
    expect(r.status, `assign milestone: HTTP ${r.status} ${brief(r.body)}`).toBe(200);
  };
  const v1 = await milestone('v1'), v2 = await milestone('v2');
  const a = await draftTask(op, seeded.projectId, `${label} 登入頁面`);
  const b = await draftTask(op, seeded.projectId, `${label} 登入 API`);
  const c = await draftTask(op, seeded.projectId, `${label} 匯出報表`);
  const d = await draftTask(op, seeded.projectId, `${label} 通知設定`);
  await assign(a.id, v1);
  await assign(b.id, v1);
  await assign(c.id, v2);
  const base = `${engineUrl()}/tasks?project_id=${seeded.projectId}`;

  // 分組：里程碑 — 「沒有里程碑」 is a group, the last one
  await webLogin(page, 'operator');
  await page.goto(base);
  await expect(page.getByTestId('task-row')).toHaveCount(4);
  await page.getByTestId('tasks-group').selectOption('milestone');
  await expect(page).toHaveURL(/[?&]group=milestone(&|$)/);
  await expect(page.getByTestId('tasks-list')).toHaveAttribute('data-group', 'milestone');
  expect(await groupKeys(page)).toEqual([v1, v2, 'none']);
  for (const [key, text, n] of [[v1, 'v1', 2], [v2, 'v2', 1], ['none', '沒有里程碑', 1]] as const) {
    await expect(group(page, key).getByTestId('task-group-label')).toHaveText(text);
    await expect(group(page, key)).toHaveAttribute('data-count', String(n));
    await expect(rowsOf(page, key)).toHaveCount(n);
  }
  await expect(rowsOf(page, 'none').first()).toHaveAttribute('data-task-id', d.id);
  const grouped = await op.ok<TaskList>(`/tasks?project_id=${seeded.projectId}&group_by=milestone&limit=50`);
  expect(grouped.groups.reduce((n, g) => n + g.count, 0), 'the group numbers add up to the total').toBe(grouped.total);
  await expect(page.getByTestId('tasks-total')).toHaveAttribute('data-count', String(grouped.total));
  await checkpoint(page, info, '01-grouped-by-milestone');

  // 篩選：里程碑 v1, with the keyboard-friendly menu of PM-2
  await page.getByTestId('filter-menu').click();
  await page.locator('[data-testid=filter-field][data-field="milestone_id"]').click();
  const option = (value: string) => page.locator(`[data-testid=filter-option][data-value="${value}"]`);
  await expect(option(v1).locator('xpath=..')).toContainText('v1');
  await expect(option('none').locator('xpath=..')).toContainText('沒有里程碑');
  await option(v1).click();
  await expect(page).toHaveURL(new RegExp(`[?&]milestone_id=${v1}(&|$)`));
  await expect(page.getByTestId('task-row')).toHaveCount(2);
  expect(await rowIds(page)).toEqual([a.id, b.id].sort());
  const chip = page.locator('[data-testid=filter-chip][data-field=milestone_id]');
  await expect(chip).toContainText('里程碑：v1');
  // a second value of the same field is OR
  await option('none').click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('task-row')).toHaveCount(3);
  expect(await rowIds(page)).toEqual([a.id, b.id, d.id].sort());
  await expect(chip).toContainText('里程碑：v1、沒有里程碑');
  expect(await groupKeys(page), 'only the groups that have tasks').toEqual([v1, 'none']);
  await page.reload();
  await expect(page.getByTestId('task-row')).toHaveCount(3);
  await expect(chip, 'the same screen after reload, the name read again').toContainText('里程碑：v1、沒有里程碑');
  await checkpoint(page, info, '02-filtered-by-milestone');

  // 欄位：里程碑 (off by default)
  await expect(page.locator('[data-testid=task-col][data-col=milestone]')).toHaveCount(0);
  await page.getByTestId('tasks-columns').click();
  await page.locator('[data-testid=column-option][data-value="milestone"]').check();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-testid=task-col][data-col=milestone]')).toHaveText('里程碑');
  await expect(row(page, a.id).locator('[data-col=milestone]')).toHaveText('v1');
  await expect(row(page, d.id).locator('[data-col=milestone]')).toHaveText('—');
  await chip.getByTestId('filter-chip-remove').click(); // the 專案 filter stays
  await expect(page).not.toHaveURL(/milestone_id=/);
  await expect(page.getByTestId('task-row')).toHaveCount(4);
  await expect(row(page, c.id).locator('[data-col=milestone]')).toHaveText('v2');
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'no horizontal page scroll @1024')
    .toBeLessThanOrEqual(0);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByTestId('tasks-columns').click(); // leave the personal column choice as it was found
  await page.locator('[data-testid=column-option][data-value="milestone"]').uncheck();
  await page.keyboard.press('Escape');

  // the board uses the same filter
  await page.goto(`${base}&layout=board&milestone_id=${v2}`);
  await expect(page.getByTestId('board-card')).toHaveCount(1);
  await expect(page.getByTestId('board-card')).toHaveAttribute('data-task-id', c.id);
  await expect(page.locator('[data-testid=filter-chip][data-field=milestone_id]')).toContainText('里程碑：v2');
});
