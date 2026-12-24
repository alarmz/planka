// Given operator 有一個專案
// When 從總覽進入依賴圖並逐一切換五個頁籤
// Then 每頁保留全部頁籤，只有目前頁標示為作用中
import { test, expect } from '../support/fixtures';
import { engineUrl, seedBoard, webLogin } from '../support/s1';

test('PM7-202 | 專案頁籤與總覽連結', {
  annotation: [{ type: 'case_id', description: 'PM7-202' }, { type: 'requirement_id', description: 'PM7-R14' }],
}, async ({ page, request }) => {
  const { projectId } = await seedBoard(request, `PM7-202-${Date.now()}`);
  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/`);
  const row = page.locator(`[data-testid="dashboard-project"][data-project-id="${projectId}"]`);
  await expect(row.getByRole('link')).toContainText(['依賴圖', '規格', 'Repository']);
  await row.getByTestId('open-graph').click();
  const tabs = page.getByTestId('project-tabs');
  for (const key of ['graph', 'specs', 'milestones', 'guidance', 'repository']) {
    const tab = tabs.getByTestId(`project-tab-${key}`);
    if (key !== 'graph') await tab.click();
    await expect(page).toHaveURL(`${engineUrl()}/projects/${projectId}/${key}`);
    await expect(tabs.getByRole('link')).toHaveText(['依賴圖', '規格', '里程碑', 'Agent 指引', 'Repository']);
    await expect(tabs.locator('[aria-current="page"]')).toHaveCount(1);
    await expect(tab).toHaveAttribute('aria-current', 'page');
  }
});
