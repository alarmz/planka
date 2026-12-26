// PM9-001 owner 編輯 Agent 指引：輸入、儲存、重新整理後還在；修改紀錄可看舊版 (PM9-R10; extension case, not in the frozen
// catalog: dev regression).
// Given 一個專案，owner 有 owner 權限，還沒有任何指引
// When owner 打開「Agent 指引」頁籤，輸入內容按「儲存」；重新整理；再改一次並儲存；在修改紀錄點第 1 版的「檢視內容」
// Then 儲存後顯示「已儲存為第 N 版，下一次執行開始生效」；重新整理後文字區還是剛存的內容；修改紀錄每存一次多一筆；
//      第 1 版看得到當時的內容（唯讀）；API 讀到的內容與版本和畫面一致；頁籤列標示目前在「Agent 指引」
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { grant } from '../support/s3';

const FIRST = '測試要能在 BusyBox 上跑\ncommit 訊息用英文';
const SECOND = `${FIRST}\n不要動 vendor/ 目錄`;

test('PM9-001 | owner 儲存指引並查看修改紀錄', {
  annotation: [{ type: 'case_id', description: 'PM9-001' }, { type: 'requirement_id', description: 'PM9-R10' }],
}, async ({ page, request }, info) => {
  const seeded = await seedBoard(request, `PM9-001-${Date.now()}`);
  grant('owner', seeded.projectId);
  const url = `${engineUrl()}/projects/${seeded.projectId}/guidance`;

  await webLogin(page, 'owner');
  await page.goto(url);
  await expect(page.getByTestId('guidance-page')).toBeVisible();
  await expect(page.getByTestId('project-tab-guidance'), 'the tab row marks this page').toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('guidance-intro')).toContainText('審查與驗證 agent 只把它當背景資訊');
  await expect(page.getByTestId('guidance-intro')).toContainText('不需要第二個人核准');
  const input = page.getByTestId('guidance-input');
  const save = page.getByTestId('guidance-save');
  await expect(input).toHaveValue('');
  await expect(save, 'nothing changed yet').toBeDisabled();
  await expect(page.getByTestId('guidance-history-empty')).toBeVisible();

  // 輸入並儲存 → 第 1 版
  await input.fill(FIRST);
  await expect(page.getByTestId('guidance-count')).toHaveText(`${[...FIRST].length} / 4,000`);
  await expect(save).toBeEnabled();
  await save.click();
  await expect(page.getByTestId('guidance-saved')).toHaveText('已儲存為第 1 版，下一次執行開始生效');
  await expect(save, 'saved: nothing left to save').toBeDisabled();
  await expect(page.getByTestId('guidance-history-row')).toHaveCount(1);
  await checkpoint(page, info, '01-saved');

  // 重新整理後內容還在（已儲存，不會跳出離開提醒）
  await page.reload();
  await expect(input).toHaveValue(FIRST);
  await expect(page.getByTestId('guidance-card')).toHaveAttribute('data-revision', '1');

  // 再改一次 → 第 2 版，修改紀錄多一筆
  await input.fill(SECOND);
  await save.click();
  await expect(page.getByTestId('guidance-saved')).toHaveText('已儲存為第 2 版，下一次執行開始生效');
  await expect(page.getByTestId('guidance-history-row')).toHaveCount(2);
  await expect(page.getByTestId('guidance-history-row').first(), 'newest first').toHaveAttribute('data-revision', '2');

  // 用鍵盤開第 1 版看得到舊內容；直接按 Esc 關閉，焦點回到原來的按鈕 (FIX-W8#6: no manual focus on 關閉 first)
  const old = page.locator('[data-testid="guidance-history-row"][data-revision="1"]');
  const opener = old.getByTestId('guidance-history-open');
  await opener.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('guidance-old')).toHaveAttribute('data-revision', '1');
  await expect(page.getByTestId('guidance-old'), 'the opened revision takes the focus').toBeFocused();
  await expect(page.getByTestId('guidance-old-content')).toHaveText(FIRST);
  await expect(input, 'viewing an old revision does not change the editor').toHaveValue(SECOND);
  await checkpoint(page, info, '02-history');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('guidance-old')).toHaveCount(0);
  await expect(opener, 'focus returns to the button that opened it').toBeFocused();
  // 滑鼠開啟後焦點留在面板，Esc 一樣有效
  await opener.click();
  await expect(page.getByTestId('guidance-old-content')).toHaveText(FIRST);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('guidance-old')).toHaveCount(0);

  // API 與畫面一致
  const owner = await engineLogin(request, 'owner');
  const g = await owner.ok<{ content: string; revision: number; history: unknown[] }>(`/projects/${seeded.projectId}/guidance`);
  expect(g.content).toBe(SECOND);
  expect(g.revision).toBe(2);
  expect(g.history).toHaveLength(2);

  // 1024px 不出現整頁橫向捲動
  await page.setViewportSize({ width: 1024, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'no horizontal page scroll @1024')
    .toBeLessThanOrEqual(0);
});
