// PM9-004 兩個人同時改指引：後存的人看到提示，輸入的內容不丟失 (PM-9「畫面」的 409 行為，屬於 PM9-R10 的儲存流程；
// extension case, not in the frozen catalog: dev regression).
// Given owner 打開「Agent 指引」頁籤（當時是第 1 版）；之後另一個 session 把指引存成第 2 版
// When owner 在畫面上輸入自己的修改並按「儲存」
// Then 顯示「別人剛剛改過，請重新載入後再修改」；文字區仍是 owner 輸入的內容；伺服器上的內容沒有被蓋掉；
//      按「重新載入最新版本」並確認後，文字區換成第 2 版的內容，可以再改再存（第 3 版）
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, seedBoard, webLogin, brief } from '../support/s1';
import { grant } from '../support/s3';
import { request as pwRequest } from '@playwright/test';

test('PM9-004 | 指引被別人改過時不覆蓋、不丟失輸入', {
  annotation: [{ type: 'case_id', description: 'PM9-004' }, { type: 'requirement_id', description: 'PM9-R10' }],
}, async ({ page, request, consoleGuard }, info) => {
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 409/, 'the stale save under test is answered 409');
  const seeded = await seedBoard(request, `PM9-004-${Date.now()}`);
  grant('owner', seeded.projectId);
  const other = await engineLogin(await pwRequest.newContext(), 'owner'); // the same owner in another session
  const path = `/projects/${seeded.projectId}/guidance`;
  let r = await other.call('PUT', path, { data: { content: '第一版', base_revision: 0 }, idempotent: true });
  expect(r.status, `seed revision 1: ${brief(r.body)}`).toBe(200);

  await webLogin(page, 'owner');
  await page.goto(`${engineUrl()}${path}`);
  const input = page.getByTestId('guidance-input');
  await expect(input).toHaveValue('第一版');

  r = await other.call('PUT', path, { data: { content: '別人存的第二版', base_revision: 1 }, idempotent: true });
  expect(r.status, `the other session saves revision 2: ${brief(r.body)}`).toBe(200);

  await input.fill('我輸入的修改');
  await page.getByTestId('guidance-save').click();
  const err = page.getByTestId('guidance-save-error');
  await expect(err).toHaveAttribute('data-conflict', 'true');
  await expect(err).toContainText('別人剛剛改過，請重新載入後再修改');
  await expect(input, 'the typed text is kept').toHaveValue('我輸入的修改');
  await expect(page.getByTestId('guidance-saved')).toHaveCount(0);
  expect((await other.ok<{ content: string; revision: number }>(path)), 'the server still has the other save')
    .toMatchObject({ content: '別人存的第二版', revision: 2 });
  await checkpoint(page, info, '01-conflict');

  page.once('dialog', (d) => void d.accept()); // replacing typed text asks first
  await page.getByTestId('guidance-reload').click();
  await expect(input).toHaveValue('別人存的第二版');
  await expect(err).toHaveCount(0);
  await input.fill('別人存的第二版\n加上我的修改');
  await page.getByTestId('guidance-save').click();
  await expect(page.getByTestId('guidance-saved')).toHaveText('已儲存為第 3 版，下一次執行開始生效');
});
