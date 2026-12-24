// PM2-010 任務頁：還沒送出的搜尋不會在「上一頁」或「清除全部」之後寫回網址 (PM-2 R5, R15; review PM-R5 #5 → FIX-W5; extension
// case, not in the frozen catalog: dev regression).
// Given 一個專案有兩個草稿任務（其中一個標題含「登入」），任務頁已套用「狀態：草稿」篩選
// When 在搜尋框輸入「登入」，300 ms 內按瀏覽器上一頁；另一次是輸入後 300 ms 內按「清除全部」
// Then 等超過 300 ms 之後：網址沒有 q（上一頁那次也沒有 state）、搜尋框是空的、清單是未搜尋的結果；
//      之後再輸入搜尋仍然正常運作
import { test, expect, checkpoint } from '../support/fixtures';
import { draftTask, engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import type { Page } from '@playwright/test';

async function pickDraft(page: Page) {
  await page.getByTestId('filter-menu').click();
  await page.locator('[data-testid=filter-field][data-field="state"]').click();
  await page.locator('[data-testid=filter-option][data-value="DRAFT"]').click();
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/[?&]state=DRAFT(&|$)/);
}

test('PM2-010 | 任務頁：待送出的搜尋在上一頁與清除全部後取消', {
  annotation: [{ type: 'case_id', description: 'PM2-010' }, { type: 'requirement_id', description: 'PM2-R5' },
    { type: 'requirement_id', description: 'PM2-R15' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const label = `PM2-010-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  await draftTask(op, seeded.projectId, `${label} 登入頁面`);
  await draftTask(op, seeded.projectId, `${label} 匯出報表`);
  const base = `${engineUrl()}/tasks?project_id=${seeded.projectId}`;
  const box = page.getByTestId('tasks-search');
  const rows = page.getByTestId('task-row');

  await webLogin(page, 'operator');
  await page.goto(base);
  await expect(rows).toHaveCount(2);

  // back within the 300 ms: the pending search is dropped, not written over the entry we returned to
  await pickDraft(page);
  await expect(rows).toHaveCount(2);
  await box.fill('登入');
  await page.goBack();
  await page.waitForTimeout(800); // well past the 300 ms delay
  await expect(page, 'the entry we went back to is untouched').toHaveURL(base);
  await expect(box, 'the box shows what the address says').toHaveValue('');
  await expect(rows).toHaveCount(2);
  await expect(page.locator('[data-testid=filter-chip][data-field=state]')).toHaveCount(0);
  await page.goForward();
  await expect(page, 'the entry we left was not given the search either').toHaveURL(/[?&]state=DRAFT(&|$)/);
  await expect(page).not.toHaveURL(/[?&]q=/);
  await expect(box).toHaveValue('');
  await checkpoint(page, info, '01-back-cancels');

  // 清除全部 within the 300 ms: filters and the typed text go, and the text does not come back as a search
  await box.fill('登入');
  await page.getByTestId('filter-clear').click();
  await page.waitForTimeout(800);
  await expect(page).not.toHaveURL(/[?&]q=/);
  await expect(page).not.toHaveURL(/state=|project_id=/);
  await expect(box).toHaveValue('');
  await expect(page.getByTestId('filter-chips')).toHaveCount(0);
  await checkpoint(page, info, '02-clear-cancels');

  // the search still works afterwards
  await page.goto(base);
  await expect(rows).toHaveCount(2);
  await box.fill('登入');
  await expect(page).toHaveURL(/[?&]q=/);
  await expect(rows).toHaveCount(1);
  await expect(page.getByTestId('task-link')).toContainText('登入');
});
