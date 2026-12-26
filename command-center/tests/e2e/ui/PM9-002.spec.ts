// PM9-002 非 owner 看到唯讀的 Agent 指引 (PM9-R11; extension case, not in the frozen catalog: dev regression).
// Given 一個專案，owner 已經存了一版指引；operator 有 operator 權限，viewer 有 viewer 權限
// When operator、viewer 各自打開「Agent 指引」頁籤
// Then 看得到指引內容與固定說明，但沒有文字區、沒有「儲存」按鈕；修改紀錄看得到，也能檢視該版內容
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, guardPage, seedBoard, webLogin, brief, type Role } from '../support/s1';
import { grant } from '../support/s3';
import { request as pwRequest } from '@playwright/test';

const TEXT = '不要動 vendor/ 目錄\n每個新檔案第一行加上註解 # guided';

test('PM9-002 | operator 與 viewer 只能看指引', {
  annotation: [{ type: 'case_id', description: 'PM9-002' }, { type: 'requirement_id', description: 'PM9-R11' }],
}, async ({ page, request, browser, consoleGuard }, info) => {
  const seeded = await seedBoard(request, `PM9-002-${Date.now()}`); // grants operator
  grant('owner', seeded.projectId);
  grant('viewer', seeded.projectId);
  const owner = await engineLogin(await pwRequest.newContext(), 'owner');
  const saved = await owner.call('PUT', `/projects/${seeded.projectId}/guidance`, { data: { content: TEXT, base_revision: 0 }, idempotent: true });
  expect(saved.status, `owner saves guidance: HTTP ${saved.status} ${brief(saved.body)}`).toBe(200);
  const url = `${engineUrl()}/projects/${seeded.projectId}/guidance`;

  const readOnly = async (p: typeof page, role: Role) => {
    await webLogin(p, role);
    await p.goto(url);
    await expect(p.getByTestId('guidance-card'), `${role}: the page says it is not editable`).toHaveAttribute('data-can-edit', 'false');
    await expect(p.getByTestId('guidance-readonly'), `${role}: sees the guidance`).toHaveText(TEXT);
    await expect(p.getByTestId('guidance-intro')).toBeVisible();
    await expect(p.getByTestId('guidance-save'), `${role}: no save button`).toHaveCount(0);
    await expect(p.getByTestId('guidance-input'), `${role}: no text box`).toHaveCount(0);
    await expect(p.getByTestId('guidance-page').locator('textarea')).toHaveCount(0);
    await expect(p.getByTestId('guidance-meta')).toContainText('只有專案 owner 可以修改');
    await expect(p.getByTestId('guidance-history-row')).toHaveCount(1);
    await p.getByTestId('guidance-history-open').click();
    await expect(p.getByTestId('guidance-old-content'), `${role}: can read a revision`).toHaveText(TEXT);
  };

  await readOnly(page, 'operator');
  await checkpoint(page, info, '01-operator-read-only');

  const viewerPage = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
  guardPage(viewerPage, consoleGuard, 'viewer');
  await readOnly(viewerPage, 'viewer');
  await viewerPage.close();
});
