// PM9-003 指引的字數上限與未儲存提醒 (PM9-R12; extension case, not in the frozen catalog: dev regression).
// Given 一個專案，owner 在「Agent 指引」頁籤
// When 輸入 4,001 字；刪成 4,000 字；輸入後不儲存就點別的頁籤（先取消、再確定）；輸入後不儲存就重新整理
// Then 超過上限時字數標成超過、有文字提示、「儲存」停用，剛好 4,000 字可以存；
//      有未儲存修改時離開會跳出確認：取消就留在原頁且內容還在，確定才離開；重新整理時瀏覽器也會提醒；
//      儲存之後離開不再提醒
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { grant } from '../support/s3';

test('PM9-003 | 字數上限與離開提醒', {
  annotation: [{ type: 'case_id', description: 'PM9-003' }, { type: 'requirement_id', description: 'PM9-R12' }],
}, async ({ page, request }, info) => {
  const seeded = await seedBoard(request, `PM9-003-${Date.now()}`);
  grant('owner', seeded.projectId);
  const url = `${engineUrl()}/projects/${seeded.projectId}/guidance`;
  await webLogin(page, 'owner');
  await page.goto(url);
  await expect(page.getByTestId('guidance-page')).toBeVisible();
  await page.getByTestId('project-tab-milestones').click(); // in-app history: 指引 → 里程碑 → 指引 (nothing typed yet: no prompt)
  await expect(page.getByTestId('milestones-page')).toBeVisible();
  await page.getByTestId('project-tab-guidance').click();
  await expect(page).toHaveURL(url);
  const input = page.getByTestId('guidance-input');
  const save = page.getByTestId('guidance-save');
  const count = page.getByTestId('guidance-count');
  await expect(input).toBeVisible();

  // 超過上限：不能儲存且有提示
  await input.fill('字'.repeat(4001));
  await expect(count).toHaveText('4,001 / 4,000');
  await expect(count).toHaveAttribute('data-over', 'true');
  await expect(page.getByTestId('guidance-over')).toContainText('超過 4,000 字');
  await expect(save, 'over the limit: cannot save').toBeDisabled();
  const red = await count.evaluate((el) => getComputedStyle(el).color);
  await checkpoint(page, info, '01-over-limit');

  // 剛好 4,000 字：可以儲存，提示消失，字數不再是紅色
  await input.fill('字'.repeat(4000));
  await expect(count).toHaveText('4,000 / 4,000');
  await expect(count).toHaveAttribute('data-over', 'false');
  await expect(page.getByTestId('guidance-over')).toHaveCount(0);
  expect(await count.evaluate((el) => getComputedStyle(el).color), 'the counter changes colour when over the limit').not.toBe(red);
  await expect(save).toBeEnabled();

  // 有未儲存修改時點別的頁籤：先取消 → 留在原頁、內容還在
  const text = '尚未儲存的指引';
  await input.fill(text);
  const dialogs: { type: string; message: string }[] = [];
  page.once('dialog', (d) => { dialogs.push({ type: d.type(), message: d.message() }); void d.dismiss(); });
  await page.getByTestId('project-tab-milestones').click();
  await expect.poll(() => dialogs.length, 'leaving with unsaved changes asks first').toBe(1);
  expect(dialogs[0].type).toBe('confirm');
  expect(dialogs[0].message).toContain('尚未儲存');
  await expect(page).toHaveURL(url);
  await expect(page.getByTestId('guidance-page')).toBeVisible();
  await expect(input, 'the typed text is still there').toHaveValue(text);

  // 上一頁也會問（取消 → 留在原頁）。上一筆紀錄是測試開頭在站內點出來的「里程碑」頁，所以這是站內的上一頁。
  page.once('dialog', (d) => { dialogs.push({ type: d.type(), message: d.message() }); void d.dismiss(); });
  await page.evaluate(() => window.history.back());
  await expect.poll(() => dialogs.length, 'the back button asks too').toBe(2);
  expect(dialogs[1].type).toBe('confirm');
  await expect(page).toHaveURL(url);
  await expect(page.getByTestId('guidance-page')).toBeVisible();
  await expect(input).toHaveValue(text);

  // 重新整理：瀏覽器的離開提醒（先真的打字，瀏覽器才會把它算成使用者操作）。取消後不會重新載入，所以不等 navigation。
  await input.pressSequentially('！');
  page.once('dialog', (d) => { dialogs.push({ type: d.type(), message: d.message() }); void d.dismiss(); });
  await page.evaluate(() => window.location.reload()).catch(() => undefined);
  await expect.poll(() => dialogs.length, 'reloading with unsaved changes asks first').toBe(3);
  expect(dialogs[2].type).toBe('beforeunload');
  await expect(input).toHaveValue(`${text}！`);

  // 再點一次並確定 → 離開，內容沒有被存
  page.once('dialog', (d) => { dialogs.push({ type: d.type(), message: d.message() }); void d.accept(); });
  await page.getByTestId('project-tab-milestones').click();
  await expect(page).toHaveURL(`${engineUrl()}/projects/${seeded.projectId}/milestones`);
  await expect(page.getByTestId('milestones-page')).toBeVisible();
  expect(dialogs).toHaveLength(4);
  const owner = await engineLogin(request, 'owner');
  const g = await owner.ok<{ content: string; history: unknown[] }>(`/projects/${seeded.projectId}/guidance`);
  expect(g.content, 'nothing was saved').toBe('');
  expect(g.history).toHaveLength(0);

  // 儲存之後離開不再提醒
  await page.getByTestId('project-tab-guidance').click();
  await input.fill('commit 訊息用英文');
  await save.click();
  await expect(page.getByTestId('guidance-saved')).toBeVisible();
  let asked = false;
  page.once('dialog', (d) => { asked = true; void d.accept(); });
  await page.getByTestId('project-tab-milestones').click();
  await expect(page.getByTestId('milestones-page')).toBeVisible();
  expect(asked, 'no prompt when everything is saved').toBe(false);
});
