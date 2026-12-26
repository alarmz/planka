// PM8-005 任務清單的 Space 預覽：開啟、J 換下一個、Esc 關閉並把焦點還給那一列；面板裡沒有會改資料的按鈕 (PM-8 R7, R8;
// ADR-0028 §9; extension case, not in the frozen catalog: dev regression). Needs X1's mount of <PeekPanel> in tasks.tsx (§4.1).
// Given operator 有權限的專案裡有兩個草稿任務（一個指定了 agent）
// When operator 在只顯示該專案的任務清單上聚焦第一列按 Space，再按 J，再按 Esc
// Then 右側面板出現且內容是第一列的任務（標題、狀態、專案）；J 後焦點到第二列、面板換成第二列的任務；Esc 關閉面板、焦點回到第二列；
//      面板開著時裡面只有「開啟任務頁」與「關閉預覽」這類前往／關閉的控制項，沒有任何會改資料的按鈕
import { test, expect, checkpoint } from '../support/fixtures';
import { draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { readyTask, registerFleetAgent, tmpDir } from '../support/s2';

test('PM8-005 | 任務清單的 Space 預覽', {
  annotation: [{ type: 'case_id', description: 'PM8-005' }, { type: 'requirement_id', description: 'PM8-R7' },
    { type: 'requirement_id', description: 'PM8-R8' }],
}, async ({ page, request }, info) => {
  test.setTimeout(240_000);
  const label = `PM8-005-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const agent = registerFleetAgent(tmpDir('pm8-005'), 'claude-ai01', [seeded.projectId], ['dev']); // no runner: nothing is claimed
  await draftTask(op, seeded.projectId, `${label} 甲`);
  await readyTask(op, seeded.projectId, `${label} 乙`, { pinned_agent: agent.agentId });

  await webLogin(page, 'operator');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${engineUrl()}/tasks?project_id=${seeded.projectId}&group=none`);
  const rows = page.locator('tr[data-task-id]');
  await expect(rows).toHaveCount(2);
  const [firstId, secondId] = await rows.evaluateAll((els) => els.map((e) => e.getAttribute('data-task-id')!));
  const first = await op.task(firstId);
  const second = await op.task(secondId);

  // R7: Space on a focused row opens the panel on that task
  await rows.nth(0).focus();
  await page.keyboard.press(' ');
  const panel = page.getByTestId('peek-panel');
  await expect(panel).toBeVisible();
  await expect(panel).toHaveAttribute('data-peek-task', firstId);
  await expect(panel.getByTestId('peek-title')).toHaveText(first.title as string);
  await expect(panel.getByTestId('peek-state')).toHaveAttribute('data-state', first.state);
  await expect(panel.getByTestId('peek-project')).toContainText(label);
  const box = await panel.boundingBox();
  expect(Math.round(box!.width), 'the panel is 420px wide').toBe(420);
  await expect(rows.nth(0), 'the list stays visible beside it').toBeInViewport();
  await checkpoint(page, info, '01-peek-first');

  // R8: nothing in the panel changes data
  const controls = await panel.locator('button, [role=button], input, select, textarea, form').evaluateAll((els) =>
    els.map((e) => e.getAttribute('data-testid') ?? e.tagName));
  expect(controls.filter((c) => !['peek-close', 'peek-open', 'peek-retry'].includes(c)), 'only open / close / retry controls').toEqual([]);

  // R7: J moves to the next row and the panel follows
  await page.keyboard.press('j');
  await expect(rows.nth(1)).toBeFocused();
  await expect(panel).toHaveAttribute('data-peek-task', secondId);
  await expect(panel.getByTestId('peek-title')).toHaveText(second.title as string);
  // the list is newest first, so which row holds the pinned task is read from the tasks themselves; one of the two is pinned
  const agentText = (t: Record<string, unknown>) => (t.pinned_agent ? 'claude-ai01' : '未指定'); // no runner: nothing claimed
  expect([first, second].filter((t) => t.pinned_agent).length, 'exactly one of the two tasks is pinned').toBe(1);
  await expect(panel.getByTestId('peek-agent')).toContainText(agentText(second));
  await page.keyboard.press('k');
  await expect(panel).toHaveAttribute('data-peek-task', firstId);
  await expect(panel.getByTestId('peek-agent')).toContainText(agentText(first));
  await page.keyboard.press('j');
  await expect(panel).toHaveAttribute('data-peek-task', secondId);
  await checkpoint(page, info, '02-peek-second');

  // R7: Esc closes it and the focus is back on the row
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await expect(rows.nth(1)).toBeFocused();

  // Space opens and Space closes again; opening the task page from the panel
  await page.keyboard.press(' ');
  await expect(panel).toHaveAttribute('data-peek-task', secondId);
  await page.keyboard.press(' ');
  await expect(panel).toBeHidden();
  await expect(rows.nth(1)).toBeFocused();
  await page.keyboard.press(' ');
  await panel.getByTestId('peek-open').click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${secondId}$`));
});
