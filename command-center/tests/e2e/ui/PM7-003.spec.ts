// PM7-003 兩個人同時改同一個里程碑的不同欄位互不覆蓋；名稱上限以字元數計 (PM7-R9；FIX-W8 #4、#7；extension case, not in the
// frozen catalog: dev regression).
// Given 一個專案有里程碑「v1」（有目標日期）；operator 已在「里程碑」頁按「編輯」打開該列
// When 另一個 session 把名稱改成「Beta」；operator 在畫面上只改日期並儲存；之後再編輯一次、清空日期並儲存；
//      新增名稱為 80 個表情符號的里程碑；再輸入 81 個
// Then 只改日期不會把名稱改回「v1」（名稱仍是「Beta」，日期是新選的）；清空日期後目標日期變成未設定；
//      80 個表情符號可以新增；81 個時顯示上限說明、「新增里程碑」停用、沒有送出請求
import { request as pwRequest } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { engineLogin, engineUrl, seedBoard, webLogin, brief } from '../support/s1';

type Listing = { items: { id: string; name: string; target_date: string | null }[] };
const smile = (n: number) => '😀'.repeat(n);

test('PM7-003 | 不同欄位的同時修改互不覆蓋；名稱上限 80 個字元', {
  annotation: [{ type: 'case_id', description: 'PM7-003' }, { type: 'requirement_id', description: 'PM7-R9' }],
}, async ({ page, request }) => {
  const seeded = await seedBoard(request, `PM7-003-${Date.now()}`);
  const op = await engineLogin(request, 'operator');
  const other = await engineLogin(await pwRequest.newContext(), 'operator'); // the same operator in another session
  const created = await op.post<{ id: string }>(`/projects/${seeded.projectId}/milestones`, { name: 'v1', target_date: '2031-01-31' });
  expect(created.status, `create milestone: HTTP ${created.status} ${brief(created.body)}`).toBe(201);
  const listing = () => op.ok<Listing>(`/projects/${seeded.projectId}/milestones`);
  const one = async (id: string) => (await listing()).items.find((m) => m.id === id);

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/projects/${seeded.projectId}/milestones`);
  const row = page.locator(`[data-testid="milestone-row"][data-milestone-id="${created.body.id}"]`);
  await row.getByTestId('milestone-edit').click();
  await expect(row.getByTestId('milestone-edit-name')).toHaveValue('v1');

  // 另一個 session 改名；畫面上只改日期
  const renamed = await other.call('PATCH', `/milestones/${created.body.id}`, { data: { name: 'Beta' } });
  expect(renamed.status, `the other session renames: HTTP ${renamed.status} ${brief(renamed.body)}`).toBe(200);
  const sent: unknown[] = [];
  page.on('request', (r) => { if (r.method() === 'PATCH') sent.push(r.postDataJSON()); });
  await row.getByTestId('milestone-edit-date').fill('2031-02-28');
  await row.getByTestId('milestone-edit-save').click();
  await expect(row).toHaveAttribute('data-mode', 'view');
  expect(sent, 'only the changed field is sent').toEqual([{ target_date: '2031-02-28' }]);
  expect(await one(created.body.id), 'the rename by the other session is kept').toMatchObject({ name: 'Beta', target_date: '2031-02-28' });
  await expect(row.getByTestId('milestone-tasks-link')).toHaveText('Beta');
  await expect(row.getByTestId('milestone-date')).toContainText('2031-02-28');

  // 清空日期：明確送 null
  await row.getByTestId('milestone-edit').click();
  await row.getByTestId('milestone-edit-date').fill('');
  await row.getByTestId('milestone-edit-save').click();
  await expect(row).toHaveAttribute('data-mode', 'view');
  expect(sent[1], 'a cleared date is an explicit null, and the name is left out').toEqual({ target_date: null });
  expect((await one(created.body.id))?.target_date ?? null).toBeNull();
  await expect(row.getByTestId('milestone-date')).toContainText('未設定');

  // 沒改任何東西按儲存：關閉，不送請求
  await row.getByTestId('milestone-edit').click();
  await row.getByTestId('milestone-edit-save').click();
  await expect(row).toHaveAttribute('data-mode', 'view');
  expect(sent, 'nothing changed: nothing sent').toHaveLength(2);

  // 名稱上限：80 個表情符號可以，81 個不行（新增）
  const posts: string[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/milestones')) posts.push(r.url()); });
  const addName = page.getByTestId('milestone-add-name');
  await addName.fill(smile(81));
  await expect(page.getByTestId('milestone-add-error')).toContainText('名稱最多 80 個字');
  await expect(page.getByTestId('milestone-add-submit')).toBeDisabled();
  await addName.press('Enter');
  expect(posts, '81 characters: nothing is sent').toEqual([]);
  await addName.fill(smile(80));
  await expect(page.getByTestId('milestone-add-error')).toHaveCount(0);
  await page.getByTestId('milestone-add-submit').click();
  await expect(page.getByTestId('milestone-row')).toHaveCount(2);
  expect((await listing()).items.map((m) => m.name), '80 astral characters are accepted').toContain(smile(80));
  await expect(addName).toHaveValue('');

  // 改名也一樣
  await row.getByTestId('milestone-edit').click();
  await row.getByTestId('milestone-edit-name').fill(smile(81));
  await expect(row.getByTestId('milestone-error')).toContainText('名稱最多 80 個字');
  await expect(row.getByTestId('milestone-edit-save')).toBeDisabled();
  await row.getByTestId('milestone-edit-name').fill(`${smile(79)}字`);
  await expect(row.getByTestId('milestone-error')).toHaveCount(0);
  await row.getByTestId('milestone-edit-save').click();
  await expect(row).toHaveAttribute('data-mode', 'view');
  expect((await one(created.body.id))?.name).toBe(`${smile(79)}字`);
});
