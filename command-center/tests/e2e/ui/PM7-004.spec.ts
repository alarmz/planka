// PM7-004 頁面開著的時候權限被降成 viewer：已開啟的編輯表單要收起來 (PM7-R11；FIX-W8 #3；extension case, not in the frozen
// catalog: dev regression).
// Given owner 在「里程碑」頁，已按「編輯備註」打了字，也按了某一列的「編輯」
// When 管理者把這個人在此專案的權限改成 viewer，頁面的定時更新（5 秒）取得新的權限
// Then 備註與里程碑都還看得到，但文字區、編輯中的列、所有按鈕都消失；伺服器上的資料沒有被改
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, seedBoard, webLogin, brief } from '../support/s1';
import { grant } from '../support/s3';

const NOTE = '等客戶回覆規格';

test('PM7-004 | 同一頁被降成 viewer 後不再有任何編輯控制項', {
  annotation: [{ type: 'case_id', description: 'PM7-004' }, { type: 'requirement_id', description: 'PM7-R11' }],
}, async ({ page, request }, info) => {
  const seeded = await seedBoard(request, `PM7-004-${Date.now()}`);
  grant('owner', seeded.projectId);
  const owner = await engineLogin(request, 'owner');
  const created = await owner.post(`/projects/${seeded.projectId}/milestones`, { name: 'Beta', target_date: '2031-01-31' });
  expect(created.status, `create milestone: HTTP ${created.status} ${brief(created.body)}`).toBe(201);
  const noted = await owner.call('PUT', `/projects/${seeded.projectId}/status-note`, { data: { note: NOTE }, idempotent: true });
  expect(noted.status, `seed the note: HTTP ${noted.status} ${brief(noted.body)}`).toBe(200);

  await webLogin(page, 'owner');
  await page.goto(`${engineUrl()}/projects/${seeded.projectId}/milestones`);
  const health = page.getByTestId('project-health');
  await expect(health).toHaveAttribute('data-can-edit', 'true');
  const row = page.getByTestId('milestone-row');
  await page.getByTestId('status-note-edit').click();
  await page.getByTestId('status-note-input').fill('降權之前打到一半的備註');
  await row.getByTestId('milestone-edit').click();
  await row.getByTestId('milestone-edit-name').fill('降權之前打到一半的名稱');
  await expect(row).toHaveAttribute('data-mode', 'edit');
  await expect(page.getByTestId('status-note-input'), 'both forms are open').toBeVisible();

  grant('viewer', seeded.projectId, 'owner'); // the same person is now a viewer of this project
  await expect(health, 'the 5-second refresh brings the new role').toHaveAttribute('data-can-edit', 'false');

  await expect(row).toHaveAttribute('data-mode', 'view');
  await expect(row).toContainText('Beta');
  await expect(row.getByTestId('milestone-date')).toContainText('2031-01-31');
  await expect(page.getByTestId('status-note-text')).toHaveText(NOTE);
  for (const id of ['status-note-input', 'status-note-save', 'status-note-edit', 'milestone-edit-name', 'milestone-edit-save', 'milestone-edit',
    'milestone-delete', 'milestone-add']) {
    await expect(page.getByTestId(id), `viewer: no ${id}`).toHaveCount(0);
  }
  await expect(page.getByTestId('milestones-page').getByRole('button'), 'no buttons at all on the page').toHaveCount(0);
  await expect(page.getByTestId('milestones-page').getByRole('textbox'), 'and nothing to type into').toHaveCount(0);
  await checkpoint(page, info, '01-downgraded');

  const now = await owner.ok<{ status_note: string | null; items: { name: string }[] }>(`/projects/${seeded.projectId}/milestones`);
  expect(now.status_note, 'nothing was written').toBe(NOTE);
  expect(now.items.map((m) => m.name)).toEqual(['Beta']);
});
