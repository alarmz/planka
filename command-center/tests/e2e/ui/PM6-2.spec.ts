// PM6-2 Insights 沒有資料 (PM-6 R10; extension case, not in the frozen catalog: dev regression).
// Given 一個剛建立、沒有任何完成任務的專案
// When operator 打開 /insights?project_id=<專案>
// Then 顯示「這段期間沒有完成的任務」；完成任務數是 0，其餘數字、階段長條與等人的時間都顯示「—」，不顯示 0 或 100%
import { test, expect } from '../support/fixtures';
import { engineUrl, seedBoard, webLogin } from '../support/s1';
import { grant } from '../support/s3';

test('PM6-2 | Insights 沒有資料時顯示說明與「—」', {
  annotation: [{ type: 'case_id', description: 'PM6-2' }, { type: 'requirement_id', description: 'PM6-R10' }],
}, async ({ page, request }) => {
  test.setTimeout(180_000);
  const seeded = await seedBoard(request, `PM6-2-${Date.now()}`);
  grant('operator', seeded.projectId);

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/insights?project_id=${seeded.projectId}`);
  await expect(page.getByTestId('insights-empty')).toContainText('這段期間沒有完成的任務');
  const value = (metric: string) => page.locator(`[data-testid=insights-stat][data-metric=${metric}] [data-testid=insights-stat-value]`);
  await expect(value('done')).toHaveText('0');
  for (const metric of ['lead_time', 'first_pass', 'avg_dev', 'ci_failure']) await expect(value(metric)).toHaveText('—');
  await expect(page.getByTestId('insights-stage')).toHaveCount(6);
  for (const text of await page.getByTestId('insights-stage-value').allTextContents()) expect(text).toBe('—');
  for (const text of await page.getByTestId('insights-wait-value').allTextContents()) expect(text).toBe('—');
  await expect(page.locator('[data-testid=insights-stage][data-longest=true]')).toHaveCount(0);
  await expect(page.getByTestId('insights-page')).not.toContainText('100%');
});
