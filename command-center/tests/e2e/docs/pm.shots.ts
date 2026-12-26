// Screenshots for docs/USER-GUIDE.md §14 (專案管理畫面：任務、看板、檢視、收件匣、Insights、里程碑、Agent 指引、指令選單),
// taken from the real app on the isolated ccs1 stack. Not an acceptance case: no evidence, no gate. It only writes the 20*–27* pictures.
// It creates two synthetic users (guide_pm_dev, guide_pm_owner; random passwords) that see only the demo project of this run.
//
//   cd command-center; set -a; . .state/s1.env; set +a
//   CC_STAGE=S1 CC_ENV_FILE=$PWD/.state/s1.env E2E_BASE_URL=http://127.0.0.1:$CC_PLANKA_PORT \
//     npx playwright test -c tests/e2e/docs/playwright.config.ts pm.shots
import { test, expect, request as pwRequest, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { dbq, draftTask, EngineApi, engineAdmin, engineUrl, envFilePath, ROOT, seedBoard } from '../support/s1';
import { command, registerFleetAgent, tmpDir } from '../support/s2';

const OUT = process.env.GUIDE_OUT ?? path.join(ROOT, 'docs', 'user-guide', 'img');

const DEV = { username: 'guide_pm_dev', password: `${randomBytes(12).toString('hex')}Aa1!` };
const OWNER = { username: 'guide_pm_owner', password: `${randomBytes(12).toString('hex')}Aa1!` };

async function apiLogin(u: { username: string; password: string }): Promise<EngineApi> {
  const api = new EngineApi(await pwRequest.newContext());
  const r = await api.call('POST', '/auth/login', { data: u });
  expect(r.status, `login ${u.username}`).toBe(200);
  return api;
}
async function uiLogin(page: Page, u: { username: string; password: string }) {
  await page.context().clearCookies();
  await page.goto(`${engineUrl()}/login`);
  const form = page.getByTestId('login-form');
  await form.getByRole('textbox').first().fill(u.username);
  await form.locator('input[type=password]').fill(u.password);
  await form.getByRole('button').first().click();
  await expect(page).not.toHaveURL(/\/login(\?|$)/);
}

async function shot(page: Page, name: string, fullPage = false) {
  await page.waitForTimeout(800);
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage });
}

function dbw(sql: string, params: Record<string, string>) {
  execFileSync(path.join(ROOT, '.venv/bin/python'), ['-c',
    'import json, sys\nfrom cc_testkit import dbw\ndbw.execute(sys.argv[1], **json.loads(sys.argv[2]))', `begin;\n${sql}\ncommit;`,
    JSON.stringify(params)], { cwd: ROOT, encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONPATH: 'tools', CC_ENV_FILE: envFilePath() } });
}

const HOUR = 3_600_000;
// the way of a finished task, in hours after it was created: [state, hours]
const STEPS: [string, number][] = [['WAIT_APPROVAL', 1], ['HOLD', 5], ['READY', 6], ['LEASED', 7], ['RUNNING', 7.1], ['REVIEW_QUEUED', 16],
  ['REVIEWING', 17], ['MERGE_PENDING', 21], ['DONE', 30]];

/** Tasks in a chosen state, written into the TEST stack's DB (cc_testkit.dbw refuses any other stack): the pictures only
 *  need a believable spread of states, not the runs that would produce them. Every task but a draft has its approval
 *  (so it counts in milestones and health); a finished one also has its state changes and attempts (so Insights has numbers). */
function seedTasks(projectId: string, agentId: string, rows: { state: string; title: string; priority: number }[]): string[] {
  const ids = rows.map(() => randomUUID());
  rows.forEach((r, i) => {
    const tid = ids[i];
    const created = Date.now() - (rows.length - i) * 20 * HOUR - 40 * HOUR;
    const at = (h: number) => new Date(created + h * HOUR).toISOString();
    const done = r.state === 'DONE';
    const params: Record<string, string> = { pid: projectId, tid, title: r.title, state: r.state, pr: String(r.priority), created: at(0),
      updated: done ? at(30) : new Date(Date.now() - (rows.length - i) * HOUR).toISOString(), apv: randomUUID(), agent: agentId, decided: at(5),
      fin1: at(10), fin2: at(16), fin3: at(21) };
    let sql = `insert into engine.tasks (id, project_id, title, capability, acceptance_policy, state, priority, created_at, updated_at)
               values (:'tid', :'pid', :'title', 'dev', 's1-default', :'state', :'pr'::int, :'created'::timestamptz, :'updated'::timestamptz);`;
    if (r.state !== 'DRAFT') {
      sql += `insert into engine.approvals (id, project_id, task_id, subject, digest, policy_version, approver, decision, approver_role, created_at, decided_at)
              values (:'apv', :'pid', :'tid', 'task', 'guide', 'guide', 'guide_pm_owner', 'approve', 'owner', :'created'::timestamptz + interval '1 hour', :'decided'::timestamptz);
              update engine.tasks set approval_id = :'apv' where id = :'tid';`;
    }
    if (done) {
      let prev = 'DRAFT';
      const events = STEPS.map(([to, h], k) => {
        Object.assign(params, { [`f${k}`]: prev, [`t${k}`]: to, [`at${k}`]: at(h) });
        prev = to;
        return `(:'pid', :'tid', ${k + 2}, 'task.transitioned', jsonb_build_object('from', :'f${k}', 'to', :'t${k}', 'actor', 'guide'), :'at${k}'::timestamptz, now())`;
      });
      sql += `insert into engine.outbox (project_id, aggregate_id, aggregate_version, type, payload, created_at, published_at) values ${events.join(', ')};
              insert into engine.attempts (task_id, stage_kind, seq, agent_id, state, verdict, failure_class, started_at, finished_at) values
              ${i === 0 ? `(:'tid', 'dev', 1, :'agent', 'failed', null, 'provider_429', :'fin1'::timestamptz, :'fin1'::timestamptz),` : ''}
              (:'tid', 'dev', ${i === 0 ? 2 : 1}, :'agent', 'succeeded', null, null, :'fin2'::timestamptz, :'fin2'::timestamptz),
              (:'tid', 'review', 1, :'agent', 'succeeded', 'accept', null, :'fin3'::timestamptz, :'fin3'::timestamptz);`;
    }
    dbw(sql, params);
  });
  return ids;
}

test('user guide screenshots: project management pages', async ({ page, request }) => {
  const userIds: Record<string, string> = {};
  for (const [u, v] of [[DEV, 'GUIDE_PM_DEV_PW'], [OWNER, 'GUIDE_PM_OWNER_PW']] as const) {
    process.env[v] = u.password;
    userIds[String(engineAdmin('ensure-user', '--username', u.username, '--password-env', v).user_id)] = u.username;
  }
  // Start clean: the demo users see only the project made by this run (earlier runs' grants are revoked, their own views deleted).
  for (const g of dbq<{ user_id: string; project_id: string }>(
    'select user_id::text, project_id::text from engine.project_grants where user_id::text = any($1)', [Object.keys(userIds)])) {
    engineAdmin('revoke', '--username', userIds[g.user_id], '--project-id', g.project_id);
  }
  const seeded = await seedBoard(request, '會員中心改版');
  engineAdmin('grant', '--username', DEV.username, '--project-id', seeded.projectId, '--role', 'operator');
  engineAdmin('grant', '--username', OWNER.username, '--project-id', seeded.projectId, '--role', 'owner');
  const op = await apiLogin(DEV);
  const owner = await apiLogin(OWNER);
  for (const api of [op, owner]) {
    for (const v of (await api.ok<{ items: { id: string; can_edit?: boolean }[] }>('/views')).items) await api.call('DELETE', `/views/${v.id}`, { idempotent: true });
  }
  const pid = seeded.projectId;
  const agent = registerFleetAgent(tmpDir('guide-pm'), 'codex-ai01', [pid], ['dev', 'review']); // no runner is started
  const ids = seedTasks(pid, agent.agentId, [
    { state: 'DONE', title: '登入頁改版', priority: 1 }, { state: 'DONE', title: '密碼重設流程', priority: 2 }, { state: 'DONE', title: '註冊信範本', priority: 2 },
    { state: 'MERGE_PENDING', title: '會員資料頁', priority: 1 }, { state: 'REVIEWING', title: '頭像上傳', priority: 2 },
    { state: 'RUNNING', title: '通知偏好設定', priority: 1 }, { state: 'READY', title: '兩步驟驗證', priority: 0 },
    { state: 'BLOCKED', title: '帳號刪除', priority: 2 }, { state: 'HOLD', title: '登入紀錄', priority: 3 },
    { state: 'DRAFT', title: '第三方登入', priority: 3 }, { state: 'FAILED', title: '匯出個人資料', priority: 1 },
  ]);
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
  const m1 = (await op.post<{ id: string }>(`/projects/${pid}/milestones`, { name: 'v1 上線', target_date: day(12) })).body.id;
  const m2 = (await op.post<{ id: string }>(`/projects/${pid}/milestones`, { name: 'v1.1 帳號安全', target_date: day(40) })).body.id;
  for (const [i, id] of ids.entries()) {
    if (i === 9) continue; // one task without a milestone
    await op.call('PUT', `/tasks/${id}/milestone`, { data: { milestone_id: i < 6 ? m1 : m2 }, idempotent: true });
  }
  await owner.call('PUT', `/projects/${pid}/status-note`, { data: { note: '會員資料頁等核准合併；匯出個人資料失敗待查。' }, idempotent: true });
  await owner.call('PUT', `/projects/${pid}/guidance`, { data: { base_revision: 0,
    content: '- 介面文字一律用繁體中文。\n- 表單驗證錯誤要顯示在欄位旁邊。\n- 不要新增第三方套件；需要時先提問。' }, idempotent: true });
  await owner.post('/views', { name: '本週要合併', query: 'state=MERGE_PENDING&state=REVIEWING', project_id: pid });
  // two things that wait for the owner: a task to approve, and (seeded above) a failed task
  const waiting = await draftTask(op, pid, '訂閱電子報');
  await command(op, waiting.id, 'submit');
  const view = (await op.post<{ id: string }>('/views', { name: '會員中心：進行中', query: `project_id=${pid}&state=RUNNING&state=REVIEWING&state=MERGE_PENDING` })).body;

  try {
    await uiLogin(page, DEV);
    const base = `${engineUrl()}/tasks?project_id=${pid}`;
    await page.goto(base);
    await expect(page.getByTestId('task-row')).toHaveCount(12);
    await shot(page, '20-tasks-list');

    await page.locator(`[data-testid=task-row][data-task-id="${ids[5]}"]`).focus();
    await page.keyboard.press('Space');
    await expect(page.getByTestId('peek-panel')).toBeVisible();
    await shot(page, '21-tasks-peek');
    await page.keyboard.press('Escape');

    await page.goto(`${base}&layout=board`);
    await expect(page.getByTestId('board-column')).toHaveCount(6);
    await shot(page, '22-tasks-board');

    await page.goto(`${base}&group=milestone`);
    await expect(page.getByTestId('task-row')).toHaveCount(12);
    await shot(page, '23-tasks-by-milestone');

    await uiLogin(page, OWNER);
    await page.goto(`${engineUrl()}/inbox`);
    await page.waitForTimeout(1500);
    await shot(page, '24-inbox');

    await page.goto(`${engineUrl()}/insights?project_id=${pid}`);
    await page.waitForTimeout(1500);
    await shot(page, '25-insights', true);

    await page.goto(`${engineUrl()}/projects/${pid}/milestones`);
    await expect(page.getByText('v1 上線').first()).toBeVisible();
    await shot(page, '26-milestones');

    await page.goto(`${engineUrl()}/projects/${pid}/guidance`);
    await page.waitForTimeout(1500);
    await shot(page, '26b-guidance');

    await page.goto(`${engineUrl()}/`);
    await page.waitForTimeout(1500);
    await page.keyboard.press('Control+k');
    await expect(page.getByTestId('palette-input')).toBeFocused();
    await page.getByTestId('palette-input').fill('會員');
    await expect(page.getByTestId('palette-item').first()).toBeVisible();
    await shot(page, '27-palette');
  } finally {
    await op.call('DELETE', `/views/${view.id}`, { idempotent: true }).catch(() => undefined);
  }
});
