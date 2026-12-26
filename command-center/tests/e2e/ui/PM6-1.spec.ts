// PM6-1 Insights 頁面 (PM-6 R9, R11, R12; extension case, not in the frozen catalog: dev regression).
// Given 一個專案：昨天完成一個任務（開發 10 分、審查 5 分、等待合併 20 分，有一個 agent 做過開發與審查），20 天前完成另一個任務
// When operator 打開 /insights?project_id=<專案>&days=7
// Then 看到五個數字方塊（完成任務數 1）、六條階段長條、agent 表；「等待合併」最長，有警示色與「最久」文字
// When 切換到 30 天
// Then 完成任務數變成 2，網址帶 days=30；重新整理後仍是 30 天
// When 點「完成任務數」
// Then 進到任務頁，網址的篩選是這個專案與狀態「完成」
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test, expect } from '../support/fixtures';
import { ROOT, envFilePath, engineUrl, seedBoard, webLogin } from '../support/s1';
import { registerFleetAgent, tmpDir } from '../support/s2';
import { grant } from '../support/s3';

/** Rows at a chosen wall-clock time (README「時間相關的測試」): written straight into the TEST stack's DB through cc_testkit.dbw. */
function dbw(sql: string, params: Record<string, string>) {
  execFileSync(path.join(ROOT, '.venv/bin/python'), ['-c',
    'import json, sys\nfrom cc_testkit import dbw\ndbw.execute(sys.argv[1], **json.loads(sys.argv[2]))', `begin;\n${sql}\ncommit;`,
    JSON.stringify(params)], { cwd: ROOT, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONPATH: 'tools', CC_ENV_FILE: envFilePath() } });
}

const iso = (base: number, minutes: number) => new Date(base + minutes * 60_000).toISOString();
const STEPS: [string, number][] = [['WAIT_APPROVAL', 1], ['HOLD', 2], ['READY', 3], ['LEASED', 4], ['RUNNING', 5], ['REVIEW_QUEUED', 14],
  ['REVIEWING', 15], ['MERGE_PENDING', 19], ['DONE', 39]];

function doneTask(projectId: string, title: string, base: number, agentId?: string): string {
  const tid = randomUUID();
  const params: Record<string, string> = { pid: projectId, tid, title, created: iso(base, 0) };
  let prev = 'DRAFT';
  const rows = STEPS.map(([to, m], i) => {
    Object.assign(params, { [`f${i}`]: prev, [`t${i}`]: to, [`at${i}`]: iso(base, m) });
    prev = to;
    return `(:'pid', :'tid', ${i + 2}, 'task.transitioned', jsonb_build_object('from', :'f${i}', 'to', :'t${i}', 'actor', 'test:pm6'), :'at${i}'::timestamptz, now())`;
  });
  let sql = `insert into engine.tasks (id, project_id, title, capability, acceptance_policy, state, created_at, updated_at)
             values (:'tid', :'pid', :'title', 'dev', 's1-default', 'DONE', :'created'::timestamptz, :'created'::timestamptz);
             insert into engine.outbox (project_id, aggregate_id, aggregate_version, type, payload, created_at, published_at) values ${rows.join(', ')};`;
  if (agentId) {
    params.agent = agentId;
    params.fin = iso(base, 30);
    sql += `insert into engine.attempts (task_id, stage_kind, seq, agent_id, state, verdict, failure_class, started_at, finished_at) values
            (:'tid', 'dev', 1, :'agent', 'failed', null, 'provider_429', :'fin'::timestamptz, :'fin'::timestamptz),
            (:'tid', 'dev', 2, :'agent', 'succeeded', null, null, :'fin'::timestamptz, :'fin'::timestamptz),
            (:'tid', 'review', 1, :'agent', 'succeeded', 'accept', null, :'fin'::timestamptz, :'fin'::timestamptz);`;
  }
  dbw(sql, params);
  return tid;
}

test('PM6-1 | Insights 數字、階段長條、agent 表、期間切換與連到任務頁', {
  annotation: [{ type: 'case_id', description: 'PM6-1' }, { type: 'requirement_id', description: 'PM6-R9, PM6-R11, PM6-R12' }],
}, async ({ page, request }) => {
  test.setTimeout(240_000);
  const seeded = await seedBoard(request, `PM6-1-${Date.now()}`);
  grant('operator', seeded.projectId);
  const agent = registerFleetAgent(tmpDir('pm6-1'), 'codex-ai01', [seeded.projectId], ['dev', 'review']);
  doneTask(seeded.projectId, '昨天完成', Date.now() - 24 * 3600_000, agent.agentId);
  doneTask(seeded.projectId, '二十天前完成', Date.now() - 20 * 24 * 3600_000);

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/insights?project_id=${seeded.projectId}&days=7`);
  const stats = page.getByTestId('insights-stat');
  await expect(stats).toHaveCount(5);                                                        // PM6-R9 five tiles
  await expect(page.locator('[data-testid=insights-stat][data-metric=done] [data-testid=insights-stat-value]')).toHaveText('1');
  await expect(page.locator('[data-testid=insights-stat][data-metric=lead_time] [data-testid=insights-stat-value]')).toHaveText('39 分');
  await expect(page.getByTestId('insights-stage')).toHaveCount(6);                           // PM6-R9 six bars
  await expect(page.getByTestId('insights-stage-bar')).toHaveCount(6);
  await expect(page.getByTestId('insights-stage-value')).toHaveCount(6);
  await expect(page.getByTestId('insights-wait')).toHaveCount(3);
  await expect(page.getByTestId('insights-wait-value')).toHaveCount(3);
  const row = page.locator(`[data-testid=insights-agent][data-agent-id="${agent.agentId}"]`); // PM6-R9 agent table
  await expect(row).toContainText('codex-ai01');
  await expect(row.getByTestId('insights-agent-dev')).toHaveText('1 / 2');
  await expect(row.getByTestId('insights-agent-review')).toHaveText('1 / 1');
  await expect(row.getByTestId('insights-agent-failure')).toContainText('provider_429');

  // PM6-R11: the longest bar (等待合併 20 分) is marked by colour AND the word「最久」
  const merge = page.locator('[data-testid=insights-stage][data-stage=merge]');
  await expect(merge).toHaveAttribute('data-longest', 'true');
  await expect(merge).toContainText('最久');
  await expect(merge).toContainText('中位數 20 分・1 筆');
  await expect(page.locator('[data-testid=insights-stage][data-longest=true]')).toHaveCount(1);
  await expect(page.locator('[data-testid=insights-stage][data-stage=dev]')).not.toContainText('最久');
  await expect(page.locator('[data-testid=insights-stage][data-stage=dev]')).toContainText('中位數 10 分・1 筆');
  const colours = await page.evaluate(() => {
    const bar = (stage: string) => getComputedStyle(document.querySelector(`[data-testid=insights-stage][data-stage=${stage}] [data-testid=insights-stage-bar]`)!).backgroundColor;
    const probe = document.createElement('span');          // --warn of styles.css, resolved by the browser to rgb()
    probe.style.backgroundColor = 'var(--warn)';
    document.body.appendChild(probe);
    const warn = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return { merge: bar('merge'), dev: bar('dev'), warn };
  });
  expect(colours.warn, '--warn resolves to a colour').not.toBe('rgba(0, 0, 0, 0)');
  expect(colours.merge, 'the longest bar uses the warning colour (--warn)').toBe(colours.warn);
  expect(colours.dev, 'other bars do not').not.toBe(colours.warn);
  // the bar length is the median: dev (10 分) is half of merge (20 分)
  const devBox = await page.locator('[data-testid=insights-stage][data-stage=dev] [data-testid=insights-stage-bar]').boundingBox();
  const mergeBox = await page.locator('[data-testid=insights-stage][data-stage=merge] [data-testid=insights-stage-bar]').boundingBox();
  expect(devBox && mergeBox && mergeBox.width > 0).toBeTruthy();
  expect(devBox!.width / mergeBox!.width).toBeGreaterThan(0.45);
  expect(devBox!.width / mergeBox!.width).toBeLessThan(0.55);

  // PM6-R9: switching the range changes the numbers and the URL; a reload keeps it
  await page.getByTestId('insights-days-30').click();
  await expect(page).toHaveURL(/[?&]days=30(&|$)/);
  await expect(page.locator('[data-testid=insights-stat][data-metric=done] [data-testid=insights-stat-value]')).toHaveText('2');
  await expect(page.getByTestId('insights-days-30')).toHaveAttribute('aria-pressed', 'true');
  await page.reload();
  await expect(page.locator('[data-testid=insights-stat][data-metric=done] [data-testid=insights-stat-value]')).toHaveText('2');
  await page.setViewportSize({ width: 1024, height: 800 });                                 // README UX 規則 6: 1024px
  const hasHScroll = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  expect(hasHScroll, 'no page-wide horizontal scroll').toBe(false);

  // PM6-R12: 完成任務數 opens the task page filtered by this project and DONE
  await page.getByTestId('insights-done-link').click();
  await expect(page).toHaveURL(/\/tasks\?/);
  const url = new URL(page.url());
  expect(url.pathname).toBe('/tasks');
  expect(url.searchParams.getAll('project_id')).toEqual([seeded.projectId]);
  expect(url.searchParams.getAll('state')).toEqual(['DONE']);
});
