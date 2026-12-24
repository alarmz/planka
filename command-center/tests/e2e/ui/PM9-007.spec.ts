// PM9-007 舊版內容讀取失敗時可以在原處重試 (PM9-R10 的修改紀錄；FIX-W8 #6；extension case, not in the frozen catalog: dev
// regression).
// Given 專案的指引有兩個版本；owner 在「Agent 指引」頁；第 1 版內容的第一次讀取會失敗（測試中斷該請求）
// When owner 用鍵盤在修改紀錄開啟第 1 版；看到錯誤後按「重試」
// Then 第一次顯示錯誤說明與「重試」；重試後同一個面板顯示第 1 版的內容；按 Esc 關閉後焦點回到原來的「檢視內容」
import { test, expect } from '../support/fixtures';
import { engineLogin, engineUrl, seedBoard, webLogin, brief } from '../support/s1';
import { grant } from '../support/s3';

test('PM9-007 | 舊版內容讀取失敗可以重試', {
  annotation: [{ type: 'case_id', description: 'PM9-007' }, { type: 'requirement_id', description: 'PM9-R10' }],
}, async ({ page, request, consoleGuard }) => {
  consoleGuard.allow(/Failed to load resource/, 'the first read of the old revision is aborted by the test');
  const seeded = await seedBoard(request, `PM9-007-${Date.now()}`);
  grant('owner', seeded.projectId);
  const owner = await engineLogin(request, 'owner');
  const path = `/projects/${seeded.projectId}/guidance`;
  for (const [content, base] of [['第一版', 0], ['第二版', 1]] as const) {
    const r = await owner.call('PUT', path, { data: { content, base_revision: base }, idempotent: true });
    expect(r.status, `seed revision ${base + 1}: ${brief(r.body)}`).toBe(200);
  }

  await webLogin(page, 'owner');
  await page.goto(`${engineUrl()}${path}`);
  await expect(page.getByTestId('guidance-history-row')).toHaveCount(2);
  let reads = 0;
  await page.route((url) => url.pathname.endsWith(`${path}/1`), async (route) => {
    reads += 1;
    if (reads === 1) return route.abort('failed');
    return route.continue();
  });

  const opener = page.locator('[data-testid="guidance-history-row"][data-revision="1"]').getByTestId('guidance-history-open');
  await opener.focus();
  await page.keyboard.press('Enter');
  const panel = page.getByTestId('guidance-old');
  await expect(panel).toHaveAttribute('data-revision', '1');
  await expect(panel.getByTestId('guidance-old-error')).toContainText('Engine 目前無法連線');
  await expect(panel.getByTestId('guidance-old-content')).toHaveCount(0);

  await panel.getByTestId('guidance-old-retry').click();
  await expect(panel.getByTestId('guidance-old-content'), 'the same revision, read again').toHaveText('第一版');
  await expect(panel.getByTestId('guidance-old-error')).toHaveCount(0);
  expect(reads).toBe(2);

  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(opener, 'focus returns to the button that opened it').toBeFocused();
  await expect(page.getByTestId('guidance-input'), 'the editor was not touched').toHaveValue('第二版');
});
