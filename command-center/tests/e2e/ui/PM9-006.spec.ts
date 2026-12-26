// PM9-006 儲存或重新載入還沒回來時繼續打字：輸入不丟失，也不會蓋掉沒看過的新版本 (PM9-R10、PM9-R12；FIX-W8 #1、#2；
// extension case, not in the frozen catalog: dev regression).
// Given owner 在「Agent 指引」頁；伺服器的回應被測試延後；另一個 session 會在中途存入新版本
// When (1) 按「儲存」後、回應回來前繼續打字；
//      (2) 儲存成功後，頁面重新讀取資料還沒回來時，另一個 session 存了更新的版本，owner 又繼續打字並儲存；
//      (3) 按「重新載入最新版本」後、資料回來前嘗試打字
// Then (1) 回應回來後多打的字還在，標示「尚未儲存」，伺服器上是送出當時的內容；
//      (2) 畫面提示別人剛改過，再按儲存被拒絕（409），伺服器上仍是別人的版本，owner 的輸入還在；
//      (3) 載入期間文字區唯讀、不能儲存；載入後顯示最新版本，再改再存成功
import { request as pwRequest, type Page } from '@playwright/test';
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, seedBoard, webLogin, brief } from '../support/s1';
import { grant } from '../support/s3';

/** Hold every request of `method` to the guidance resource until `open()` is called. */
async function hold(page: Page, method: string, projectId: string) {
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  let seen = 0;
  const pattern = (url: URL) => url.pathname.endsWith(`/api/v1/projects/${projectId}/guidance`);
  await page.route(pattern, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    seen += 1;
    await gate;
    return route.continue();
  });
  return { open: async () => { open(); }, seen: () => seen };  // the handler stays: unrouting while it waits made Playwright settle the route twice
}

test('PM9-006 | 等待回應時的輸入不丟失，也不覆蓋別人的新版本', {
  annotation: [{ type: 'case_id', description: 'PM9-006' }, { type: 'requirement_id', description: 'PM9-R10' },
    { type: 'requirement_id', description: 'PM9-R12' }],
}, async ({ page, request, consoleGuard }, info) => {
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 409/, 'the stale save under test is answered 409');
  const seeded = await seedBoard(request, `PM9-006-${Date.now()}`);
  grant('owner', seeded.projectId);
  const other = await engineLogin(await pwRequest.newContext(), 'owner'); // the same owner in another session
  const path = `/projects/${seeded.projectId}/guidance`;
  const server = () => other.ok<{ content: string; revision: number }>(path);

  await webLogin(page, 'owner');
  await page.goto(`${engineUrl()}${path}`);
  const input = page.getByTestId('guidance-input');
  const save = page.getByTestId('guidance-save');
  await expect(input).toHaveValue('');

  // (1) 儲存送出後繼續打字
  await input.fill('第一段');
  let held = await hold(page, 'PUT', seeded.projectId);
  await save.click();
  await expect.poll(held.seen, 'the save is on its way').toBe(1);
  await input.fill('第一段\n送出之後才打的第二段');
  await held.open();
  await expect(page.getByTestId('guidance-saved')).toHaveText('已儲存為第 1 版，下一次執行開始生效');
  await expect(input, 'what was typed after the save left is still there').toHaveValue('第一段\n送出之後才打的第二段');
  await expect(page.getByTestId('guidance-dirty'), 'and it is shown as not saved').toBeVisible();
  await expect(save).toBeEnabled();
  expect(await server(), 'the server has what was sent').toMatchObject({ content: '第一段', revision: 1 });
  let asked = 0; // leaving now still asks: there is unsaved text
  page.once('dialog', (d) => { asked += 1; void d.dismiss(); });
  await page.getByTestId('project-tab-milestones').click();
  await expect.poll(() => asked).toBe(1);
  await expect(input).toHaveValue('第一段\n送出之後才打的第二段');

  // (2) 儲存成功後的重新讀取還沒回來，別人存了新版本，owner 繼續打字
  held = await hold(page, 'GET', seeded.projectId);
  await save.click();
  await expect(page.getByTestId('guidance-saved')).toHaveText('已儲存為第 2 版，下一次執行開始生效');
  await expect.poll(held.seen, 'the refresh after the save is waiting').toBe(1);
  const r = await other.call('PUT', path, { data: { content: '別人存的第三版', base_revision: 2 }, idempotent: true });
  expect(r.status, `the other session saves revision 3: ${brief(r.body)}`).toBe(200);
  await input.fill('第一段\n第二段\n我接著打的第三段');
  await held.open();
  const err = page.getByTestId('guidance-save-error');
  await expect(err, 'a newer revision arrived under the text being typed').toHaveAttribute('data-conflict', 'true');
  await expect(err).toContainText('別人剛剛改過，請重新載入後再修改');
  await expect(input, 'the typed text is kept').toHaveValue('第一段\n第二段\n我接著打的第三段');
  const answered = page.waitForResponse((res) => res.request().method() === 'PUT' && new URL(res.url()).pathname.endsWith(path));
  await save.click();
  expect((await answered).status(), 'the save names the revision the text was written against, so it is refused').toBe(409);
  await expect(save).toHaveText('儲存');
  await expect(page.getByTestId('guidance-saved'), 'the stale save is refused').toHaveCount(0);
  await expect(err).toHaveAttribute('data-conflict', 'true');
  expect(await server(), 'the revision nobody here had seen is not overwritten').toMatchObject({ content: '別人存的第三版', revision: 3 });
  await expect(input).toHaveValue('第一段\n第二段\n我接著打的第三段');
  await checkpoint(page, info, '01-stale-draft');

  // (3) 重新載入最新版本：資料回來前不能打字、不能儲存
  held = await hold(page, 'GET', seeded.projectId);
  page.once('dialog', (d) => void d.accept()); // replacing typed text asks first
  await page.getByTestId('guidance-reload').click();
  await expect.poll(held.seen, 'the reload is waiting').toBe(1);
  await expect(page.getByTestId('guidance-reloading')).toBeVisible();
  await expect(input, 'locked until the latest revision is on screen').toHaveAttribute('readonly', '');
  await input.focus();
  await page.keyboard.type('載入期間打的字');
  await expect(save).toBeDisabled();
  await held.open();
  await expect(input).toHaveValue('別人存的第三版');
  await expect(page.getByTestId('guidance-reloading')).toHaveCount(0);
  await expect(input).not.toHaveAttribute('readonly', '');
  await expect(err).toHaveCount(0);
  await input.fill('別人存的第三版\n加上我的修改');
  await save.click();
  await expect(page.getByTestId('guidance-saved')).toHaveText('已儲存為第 4 版，下一次執行開始生效');
  expect(await server()).toMatchObject({ content: '別人存的第三版\n加上我的修改', revision: 4 });
});
