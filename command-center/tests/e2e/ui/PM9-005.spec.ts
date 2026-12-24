// PM9-005 有未儲存修改時按上一頁並取消：留在原頁，而且原本可以「下一頁」去的頁面還在 (PM9-R12；FIX-W8 #5；extension case,
// not in the frozen catalog: dev regression).
// Given owner 依序走過 里程碑 → Agent 指引 → 規格，再按上一頁回到 Agent 指引，並輸入了還沒儲存的內容
// When 按瀏覽器的上一頁並在確認視窗按取消；再按下一頁並按確定
// Then 取消後留在 Agent 指引、輸入的內容還在；之後按下一頁會到原本的「規格」頁（歷史紀錄沒有被截掉）
import { test, expect } from '../support/fixtures';
import { engineUrl, seedBoard, webLogin } from '../support/s1';
import { grant } from '../support/s3';

test('PM9-005 | 取消上一頁之後仍然可以前進到原本的下一頁', {
  annotation: [{ type: 'case_id', description: 'PM9-005' }, { type: 'requirement_id', description: 'PM9-R12' }],
}, async ({ page, request }) => {
  const seeded = await seedBoard(request, `PM9-005-${Date.now()}`);
  grant('owner', seeded.projectId);
  const base = `${engineUrl()}/projects/${seeded.projectId}`;
  await webLogin(page, 'owner');
  await page.goto(`${base}/milestones`);
  await expect(page.getByTestId('milestones-page')).toBeVisible();
  await page.getByTestId('project-tab-guidance').click();
  await expect(page.getByTestId('guidance-page')).toBeVisible();
  await page.getByTestId('project-tab-specs').click();
  await expect(page).toHaveURL(`${base}/specs`);
  await page.evaluate(() => window.history.back()); // nothing typed yet: no prompt
  await expect(page).toHaveURL(`${base}/guidance`);

  const input = page.getByTestId('guidance-input');
  const text = '尚未儲存的指引';
  await input.fill(text);
  const dialogs: string[] = [];

  // 上一頁 → 取消：留在原頁，內容還在
  page.once('dialog', (d) => { dialogs.push(d.type()); void d.dismiss(); });
  await page.evaluate(() => window.history.back());
  await expect.poll(() => dialogs.length, 'the back button asks first').toBe(1);
  await expect(page).toHaveURL(`${base}/guidance`);
  await expect(page.getByTestId('guidance-page')).toBeVisible();
  await expect(input, 'the typed text is still there').toHaveValue(text);

  // 下一頁 → 取消：一樣留在原頁
  page.once('dialog', (d) => { dialogs.push(d.type()); void d.dismiss(); });
  await page.evaluate(() => window.history.forward());
  await expect.poll(() => dialogs.length, 'the forward button asks too').toBe(2);
  await expect(page).toHaveURL(`${base}/guidance`);
  await expect(input).toHaveValue(text);

  // 下一頁 → 確定：到原本的「規格」頁（取消上一頁沒有把它從歷史紀錄截掉）
  page.once('dialog', (d) => { dialogs.push(d.type()); void d.accept(); });
  await page.evaluate(() => window.history.forward());
  await expect.poll(() => dialogs.length).toBe(3);
  await expect(page, 'the forward entry survived the refused back').toHaveURL(`${base}/specs`);
  expect(dialogs).toEqual(['confirm', 'confirm', 'confirm']);

  // 再按兩次上一頁（已離開指引頁，不再提醒）會經過指引回到里程碑：前面的紀錄也沒有多出一筆
  await page.evaluate(() => window.history.back());
  await expect(page).toHaveURL(`${base}/guidance`);
  await expect(input, 'the unsaved text was given up when leaving was confirmed').toHaveValue('');
  await page.evaluate(() => window.history.back());
  await expect(page).toHaveURL(`${base}/milestones`);
  expect(dialogs, 'no further prompts').toHaveLength(3);
});
