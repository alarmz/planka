// PM8-007 按「?」顯示快捷鍵說明；焦點在輸入框時不觸發 (PM-8 R11, R10; ADR-0028 §9; extension case, not in the frozen catalog:
// dev regression).
// Given operator 在任務頁
// When 焦點在搜尋框時打「?」與「j」；把焦點移出搜尋框後按「?」；按 Esc
// Then 在搜尋框裡只是打字；在外面按「?」出現快捷鍵說明，內容有 Ctrl+K、Space、J／K、↑／↓、Enter、Esc、U、?；Esc 關閉
import { test, expect, checkpoint } from '../support/fixtures';
import { engineUrl, webLogin } from '../support/s1';

test('PM8-007 | 快捷鍵說明', {
  annotation: [{ type: 'case_id', description: 'PM8-007' }, { type: 'requirement_id', description: 'PM8-R11' },
    { type: 'requirement_id', description: 'PM8-R10' }],
}, async ({ page }, info) => {
  test.setTimeout(120_000);
  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/tasks`);
  const help = page.getByTestId('shortcut-help');

  // R10: typed into the task search box, nothing fires
  const box = page.getByTestId('tasks-search');
  await box.focus();
  await page.keyboard.type('?j');
  await expect(box).toHaveValue('?j');
  await expect(help).toBeHidden();
  await expect(page.getByTestId('palette')).toBeHidden();

  // R11
  await page.getByTestId('nav-tasks').focus();
  await page.keyboard.press('?');
  await expect(help).toBeVisible();
  const text = await help.innerText();
  for (const k of ['Ctrl', 'K', 'Space', 'J', '↑', '↓', 'Enter', 'Esc', 'U', '?']) expect(text, k).toContain(k);
  await checkpoint(page, info, '01-shortcut-help');
  await page.keyboard.press('Escape');
  await expect(help).toBeHidden();
  await expect(page.getByTestId('nav-tasks')).toBeFocused();
});
