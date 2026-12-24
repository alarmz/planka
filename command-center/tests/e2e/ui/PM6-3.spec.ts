// PM6-3 Insights 切換篩選：舊數字不跟著新篩選出現；新查詢失敗可重試 (PM-6 R9, R12; README UX 規則 1、7; FIX-W6 / PM-R6 #2;
// extension case, not in the frozen catalog: dev regression).
// Given 兩個專案 A（12 件完成、agent codex-ai01）與 B（3 件完成、agent claude-ai01）；測試攔截 GET /projects 與 GET /insights 回固定資料
// When 看 A 時改勾 B，B 的回應被延遲
// Then 延遲期間顯示「載入中」，不顯示 A 的 12 件與 A 的 agent，也沒有可以點的「完成任務數」；篩選元件仍在；B 回來後顯示 3 件與 B 的 agent，
//      「完成任務數」連到 B
// When 切到 30 天，B 的回應是 500
// Then 顯示錯誤與「重試」，不顯示 B 7 天的數字；篩選元件仍可用；按「重試」後出現 B 30 天的數字
import type { Page, Route } from '@playwright/test';
import { test, expect } from '../support/fixtures';
import { engineUrl, webLogin } from '../support/s1';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const PROJECTS = { items: [{ id: A, name: 'PM6-3 專案 A', counts: {}, last_updated: '2026-12-01T00:00:00Z' },
  { id: B, name: 'PM6-3 專案 B', counts: {}, last_updated: '2026-12-01T00:00:00Z' }], next_cursor: null, snapshot_version: 0 };

function report(done: number, agent: string) {
  const stage = (key: string, label: string, s: number) => ({ stage: key, label, median_s: s, samples: done });
  return {
    range: { from: '2026-12-17T00:00:00Z', to: '2026-12-24T00:00:00Z' },
    summary: { done, lead_time_median_s: 3600, first_pass_rate: 0.5, avg_dev_attempts: 1.5, ci_failure_rate: 0.25 },
    stages: [stage('planning', '規劃', 60), stage('queued', '待開始', 60), stage('dev', '開發', 600), stage('check', '審查與驗證', 300),
      stage('merge', '等待合併', 1200), { stage: 'done', label: '完成', median_s: null, samples: 0 }],
    agents: [{ agent_id: `agent-${agent}`, unix_user: agent, provider: agent.split('-')[0], dev: { attempts: done, succeeded: done },
      review: { attempts: 0, accept: 0 }, validation: { attempts: 0, pass: 0 }, failures: {} }],
    waiting_on_people: { approval_median_s: 600, merge_approval_median_s: null, question_answer_median_s: null },
  };
}

const json = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const doneValue = (page: Page) => page.locator('[data-testid=insights-stat][data-metric=done] [data-testid=insights-stat-value]');

test('PM6-3 | Insights 切換篩選時不混用舊數字，新查詢失敗可重試', {
  annotation: [{ type: 'case_id', description: 'PM6-3' }, { type: 'requirement_id', description: 'PM6-R9, PM6-R12' }],
}, async ({ page, consoleGuard }) => {
  test.setTimeout(120_000);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 500/, 'the test answers GET /insights with 500 on purpose');

  let releaseB: () => void = () => {};
  const bHeld = new Promise<void>((resolve) => { releaseB = resolve; });
  let fail30 = true;
  await page.route(/\/api\/v1\/projects(\?.*)?$/, (route) => json(route, 200, PROJECTS));
  await page.route('**/api/v1/insights?**', async (route) => {
    const q = new URL(route.request().url()).searchParams;
    const pids = q.getAll('project_id');
    if (pids.length === 1 && pids[0] === A) return json(route, 200, report(12, 'codex-ai01'));
    if (pids.length === 1 && pids[0] === B && q.get('days') === '7') { await bHeld; return json(route, 200, report(3, 'claude-ai01')); }
    if (pids.length === 1 && pids[0] === B && q.get('days') === '30') {
      return fail30 ? json(route, 500, { code: 'internal', message: 'test: injected failure' }) : json(route, 200, report(5, 'claude-ai01'));
    }
    return json(route, 200, report(0, 'nobody'));
  });

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/insights?project_id=${A}&days=7`);
  await expect(doneValue(page)).toHaveText('12');
  await expect(page.locator('[data-testid=insights-agent][data-agent-id="agent-codex-ai01"]')).toBeVisible();

  // switch A -> B while B's answer is held back
  await page.getByTestId('insights-project-filter').click();
  await page.locator(`[data-testid=insights-project-option][data-project-id="${A}"]`).uncheck();
  await page.locator(`[data-testid=insights-project-option][data-project-id="${B}"]`).check();
  await expect(page).toHaveURL(new RegExp(`project_id=${B}`));
  await expect(page.getByTestId('insights-loading')).toBeVisible();
  await expect(page.getByTestId('insights-stat'), 'A\'s numbers are not shown under B\'s filter').toHaveCount(0);
  await expect(page.getByTestId('insights-done-link'), 'no link to B carrying A\'s count').toHaveCount(0);
  await expect(page.getByTestId('insights-agent')).toHaveCount(0);
  await expect(page.getByText('codex-ai01')).toHaveCount(0);
  await expect(page.getByTestId('insights-project-filter'), 'the filters stay usable').toBeVisible();
  await expect(page.getByTestId('insights-days-30')).toBeEnabled();

  releaseB();
  await expect(doneValue(page)).toHaveText('3');
  await expect(page.locator('[data-testid=insights-agent][data-agent-id="agent-claude-ai01"]')).toBeVisible();
  await expect(page.getByTestId('insights-loading')).toHaveCount(0);
  expect(new URL(await page.getByTestId('insights-done-link').getAttribute('href') ?? '', 'http://x').searchParams.getAll('project_id')).toEqual([B]);

  // the new query fails: error + retry for THIS query, not B's 7-day numbers
  await page.keyboard.press('Escape');
  await page.getByTestId('insights-days-30').click();
  await expect(page).toHaveURL(/[?&]days=30(&|$)/);
  const error = page.getByTestId('insights-error');
  await expect(error).toBeVisible();
  await expect(error.getByTestId('insights-retry')).toBeVisible();
  await expect(page.getByTestId('insights-stat')).toHaveCount(0);
  await expect(page.getByTestId('insights-days-7'), 'the filters stay usable after a failure').toBeEnabled();
  await expect(page.getByTestId('insights-project-filter')).toBeVisible();

  fail30 = false;
  await error.getByTestId('insights-retry').click();
  await expect(doneValue(page)).toHaveText('5');
  await expect(page.getByTestId('insights-error')).toHaveCount(0);
});
