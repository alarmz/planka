// PM7-005 儲存送出後、回應回來前，表單鎖住，回應不會蓋掉之後的輸入 (PM7-R9、PM7-R11 的寫入流程；FIX-W8 #1；extension
// case, not in the frozen catalog: dev regression).
// Given owner 在「里程碑」頁；伺服器的回應被測試延後
// When 編輯里程碑並按「儲存」、編輯備註並按「儲存備註」、新增里程碑並按「新增里程碑」，各自在回應回來前嘗試繼續輸入、取消、按 Esc
// Then 等待期間輸入欄是唯讀、「取消」停用、Esc 不會關閉表單；回應回來後表單才關閉（或清空），存進去的就是畫面上最後看到的內容
import type { Page } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { engineLogin, engineUrl, seedBoard, webLogin, brief } from '../support/s1';
import { grant } from '../support/s3';

/** Hold every request of `method` whose path ends with `suffix` until `open()` is called. */
async function hold(page: Page, method: string, suffix: string) {
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  let seen = 0;
  const pattern = (url: URL) => url.pathname.endsWith(suffix);
  await page.route(pattern, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    seen += 1;
    await gate;
    return route.continue();
  });
  return { open: async () => { open(); }, seen: () => seen };  // the handler stays: unrouting while it waits made Playwright settle the route twice
}

test('PM7-005 | 儲存等待期間表單鎖住，不會丟失或蓋掉輸入', {
  annotation: [{ type: 'case_id', description: 'PM7-005' }, { type: 'requirement_id', description: 'PM7-R9' }],
}, async ({ page, request }) => {
  const seeded = await seedBoard(request, `PM7-005-${Date.now()}`);
  grant('owner', seeded.projectId);
  const owner = await engineLogin(request, 'owner');
  const created = await owner.post<{ id: string }>(`/projects/${seeded.projectId}/milestones`, { name: 'v1', target_date: '2031-01-31' });
  expect(created.status, `create milestone: HTTP ${created.status} ${brief(created.body)}`).toBe(201);
  const listing = () => owner.ok<{ status_note: string | null; items: { name: string }[] }>(`/projects/${seeded.projectId}/milestones`);

  await webLogin(page, 'owner');
  await page.goto(`${engineUrl()}/projects/${seeded.projectId}/milestones`);
  const row = page.locator(`[data-testid="milestone-row"][data-milestone-id="${created.body.id}"]`);

  // 編輯里程碑
  await row.getByTestId('milestone-edit').click();
  const name = row.getByTestId('milestone-edit-name');
  await name.fill('v1 改名');
  let held = await hold(page, 'PATCH', `/milestones/${created.body.id}`);
  await row.getByTestId('milestone-edit-save').click();
  await expect.poll(held.seen, 'the save is on its way').toBe(1);
  await expect(name, 'locked while saving').toHaveAttribute('readonly', '');
  await expect(row.getByTestId('milestone-edit-date')).toHaveAttribute('readonly', '');
  await expect(row.getByTestId('milestone-edit-cancel')).toBeDisabled();
  await name.focus();
  await page.keyboard.type('（之後打的字）');
  await page.keyboard.press('Escape');
  await expect(row, 'Esc does not close a form that is being saved').toHaveAttribute('data-mode', 'edit');
  await expect(name, 'nothing can be typed that the answer would then throw away').toHaveValue('v1 改名');
  await held.open();
  await expect(row).toHaveAttribute('data-mode', 'view');
  await expect(row.getByTestId('milestone-tasks-link')).toHaveText('v1 改名');
  expect((await listing()).items.map((m) => m.name)).toEqual(['v1 改名']);

  // 備註
  await page.getByTestId('status-note-edit').click();
  const note = page.getByTestId('status-note-input');
  await note.fill('等客戶回覆');
  held = await hold(page, 'PUT', `/projects/${seeded.projectId}/status-note`);
  await page.getByTestId('status-note-save').click();
  await expect.poll(held.seen).toBe(1);
  await expect(note, 'locked while saving').toHaveAttribute('readonly', '');
  await expect(page.getByTestId('status-note-cancel')).toBeDisabled();
  await note.focus();
  await page.keyboard.type('（之後打的字）');
  await page.keyboard.press('Escape');
  await expect(note, 'still open, unchanged').toHaveValue('等客戶回覆');
  await held.open();
  await expect(page.getByTestId('status-note-text')).toHaveText('等客戶回覆');
  expect((await listing()).status_note).toBe('等客戶回覆');

  // 新增
  const addName = page.getByTestId('milestone-add-name');
  await addName.fill('v2');
  held = await hold(page, 'POST', `/projects/${seeded.projectId}/milestones`);
  await page.getByTestId('milestone-add-submit').click();
  await expect.poll(held.seen).toBe(1);
  await expect(addName, 'locked while adding').toHaveAttribute('readonly', '');
  await expect(page.getByTestId('milestone-add-date')).toHaveAttribute('readonly', '');
  await addName.focus();
  await page.keyboard.type('（之後打的字）');
  await expect(addName).toHaveValue('v2');
  await held.open();
  await expect(page.getByTestId('milestone-row')).toHaveCount(2);
  await expect(addName, 'cleared for the next one, and editable again').toHaveValue('');
  await expect(addName).not.toHaveAttribute('readonly', '');
  expect((await listing()).items.map((m) => m.name).sort()).toEqual(['v1 改名', 'v2']);
});
