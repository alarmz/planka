// PM5-8 收件匣：切換類型時，答案還沒到不說「沒有」，載入失敗有「重試」 (PM5-R12; README UX 規則 1; FIX-W7 第 3 項; extension case,
// not in the frozen catalog: dev regression).
// Given 收件匣最新的項目都是「放行」，唯一的「提問」排在清單的 200 筆之外（測試攔截 GET /me/inbox：整個收件匣與「放行」只回放行
//       的列，「提問」回那一筆提問，並且可以讓它延遲或回 500）
// When 從「全部」切到「提問」而答案延遲；從「放行」切到「提問」而請求失敗，按「重試」；從「全部」切到「提問」而請求失敗，之後恢復
// Then 答案到之前顯示載入中，不是「這個類型沒有等你處理的事」；失敗時顯示錯誤說明與「重試」，不是一直載入中，也不是空白；
//      重試成功或下一次更新成功後列出那一筆提問
import { test, expect, checkpoint } from '../support/fixtures';
import { engineUrl, webLogin } from '../support/s1';

type Item = { key: string; type: string; title: string; project_id: string | null; project_name: string | null; task_id: string | null;
  since: string; unread: boolean; link: string };
const item = (type: string, n: number): Item => ({ key: `${type}:00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, type,
  title: `PM5-8 ${type} ${n}`, project_id: null, project_name: null, task_id: null,
  since: new Date(Date.UTC(2026, 11, 24) - n * 60_000).toISOString(), unread: false, link: '/inbox' });

test('PM5-8 | 收件匣：切換類型的載入中、失敗與重試', {
  annotation: [{ type: 'case_id', description: 'PM5-8' }, { type: 'requirement_id', description: 'PM5-R12' }],
}, async ({ page, consoleGuard }, info) => {
  test.setTimeout(180_000);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 500/, 'the test answers GET /me/inbox?type=question with 500 on purpose');
  const releases = [item('release', 1), item('release', 2), item('release', 3)];
  const question = item('question', 500);
  let questions: 'ok' | 'fail' | 'held' = 'ok';
  let letGo: () => void = () => undefined;
  const gate = new Promise<void>((done) => { letGo = done; });  // made before any request, so letting go can never come too early
  await page.route((url) => url.pathname === '/api/v1/me/inbox', async (route) => {
    const type = new URL(route.request().url()).searchParams.get('type');
    if (type !== 'question') return route.fulfill({ json: { items: releases, unread_count: 0 } });
    if (questions === 'fail') return route.fulfill({ status: 500, json: { code: 'internal', message: 'test: injected failure' } });
    if (questions === 'held') await gate;
    return route.fulfill({ json: { items: [question], unread_count: 0 } });
  });
  const rows = page.getByTestId('inbox-row');
  const asked = page.locator(`[data-testid="inbox-row"][data-key="${question.key}"]`);
  const empty = page.getByTestId('inbox-empty');
  const loading = page.getByTestId('inbox-loading');
  const error = page.getByTestId('inbox-error');

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/inbox`);
  await expect(rows).toHaveCount(3);

  // the answer is late: the rows of the whole inbox do not answer for 提問
  questions = 'held';
  await page.getByTestId('inbox-filter-question').click();
  await expect(page).toHaveURL(/\/inbox\?type=question$/);
  await expect(loading).toBeVisible();
  await expect(empty, 'not "nothing here" before the answer is in').toHaveCount(0);
  await expect(rows, 'the 放行 rows are not shown under 提問').toHaveCount(0);
  await checkpoint(page, info, '01-waiting-for-the-answer');
  questions = 'ok';
  letGo();
  await expect(asked).toBeVisible();
  await expect(rows).toHaveCount(1);

  // 放行 → 提問 fails: an error with 重試, neither loading for ever nor empty
  await page.getByTestId('inbox-filter-release').click();
  await expect(rows).toHaveCount(3);
  questions = 'fail';
  await page.getByTestId('inbox-filter-question').click();
  await expect(error).toBeVisible();
  await expect(error).toContainText('收件匣載入失敗');
  await expect(loading).toHaveCount(0);
  await expect(empty).toHaveCount(0);
  await expect(rows).toHaveCount(0);
  await page.waitForTimeout(6_000);  // one more refresh fails as well
  await expect(error, 'still the error after the next refresh failed').toBeVisible();
  await expect(empty).toHaveCount(0);
  await checkpoint(page, info, '02-failed');
  questions = 'ok';
  await page.getByTestId('inbox-retry').click();
  await expect(asked).toBeVisible();
  await expect(error).toHaveCount(0);

  // 全部 → 提問 fails: not reported as empty from the rows of the whole inbox; the next refresh that works shows the row
  await page.getByTestId('inbox-filter-all').click();
  await expect(rows).toHaveCount(3);
  questions = 'fail';
  await page.getByTestId('inbox-filter-question').click();
  await expect(error).toBeVisible();
  await expect(empty).toHaveCount(0);
  questions = 'ok';
  await expect(asked, 'the refresh recovers without a click').toBeVisible({ timeout: 15_000 });
  await expect(error).toHaveCount(0);
});
