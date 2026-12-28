// I7-104 匯入精靈第 7 步「請 AI 起草」：顯示起草進度、沒有可用的規劃 agent 時顯示後端的提示、重新整理後接續（W5 3；ADR-0024
// I7-001 的 AI 路徑在畫面上的部分；草稿真的被起草由後端整合測試涵蓋。extension case, not in the frozen catalog: dev regression）。
// Given outsider 有 project_creator，已用 app2 開始匯入並建好看板（新專案沒有指派任何 agent）
// When outsider 打開第 7 步，按「請 AI 起草」，再重新整理
// Then 起草進度依 API 的 spec_state 標出目前狀態（已請求／規劃中／等待回答／失敗／完成）；plan_agent_available 為 false 時顯示後端的
//      hint；起草進行中不提供「我自己寫」；重新整理後狀態一樣；失敗時提供「再請 AI 起草一次」與「改成我自己寫」
// 第二例（P2-RW5 major：由測試驅動規劃 agent，每個狀態都是確定的）：
// Given 同上的匯入（新專案還沒有規劃 agent）
// When outsider 按「請 AI 起草」；之後才登記一個 capability 為 plan、只指派到這個新專案的 agent（token 寫在 0600 檔；登記前，共用 stack
//      上別的測試留下、還沒有專案的規劃工作先由 outsider（project_creator）退回，這個 agent 才會領到自己的請求）；
//      測試以 agent 的 Bearer token 直接走 runner 協定（POST /runner/claim、/attempts/{id}/events、
//      /attempts/{id}/finish）：領取並 ACK → 送出一個 question 事件並以 outcome needs_input 結束 → outsider 點「到提案頁回答」並以 API
//      回答 → 連續三次領取、ACK、exit_code 1 結束 → outsider 按「再請 AI 起草一次」→ 領取新請求、ACK、以合格的規格草稿成功結束
// Then 畫面依序顯示 已請求（沒有規劃 agent 的提示；登記後提示消失）→ 規劃中 → 等待回答（連到 /proposals/{request_id}）→ 失敗（「再請 AI 起草一次」「改成我自己寫」）；
//      進行中沒有「我自己寫」；重試是新的請求；最後第 7 步「完成」並顯示 AI 已起草，API 的 revision_id 指到一個 agent 寫的草稿版本
// 第三例（失敗後改成自己寫、補充說明含敏感資料）：
// Given 同上的一筆新匯入
// When outsider 在補充說明填入像 AWS access key 的字串並按「請 AI 起草」；再不填說明請 AI 起草，之後登記的 plan agent（同第二例的做法）
//      三次失敗；outsider 按「改成我自己寫」
//      先取消、再確認
// Then 第一次顯示含「敏感」的中文錯誤（API 422 secret_detected），補充說明欄被清空，什麼都沒記錄；失敗後取消確認什麼都不送（仍是 AI、
//      失敗）；確認後第 7 步完成、寫法為「自己寫」
import fs from 'node:fs';
import { test, expect, checkpoint } from '../support/fixtures';
import { brief, engineAdmin, engineLogin, engineUrl, idem, pollUntil, s1Env, webLogin, type EngineApi, type Role } from '../support/s1';
import { app2Target, makeRepoAdmin } from '../support/r4';
import { registerFleetAgent, tmpDir, type FleetAgent } from '../support/s2';
import { request as pwRequest, type APIRequestContext, type Locator } from '@playwright/test';
import { dropOutsiderGrants } from '../support/s3';

test.afterEach(() => dropOutsiderGrants());   // the outsider identity owns nothing on this stack once the test is over

type Step = { key: string; status: string; spec_state: string | null; plan_agent_available: boolean; hint: string | null; mode: string | null;
  request_id?: string | null; revision_id?: string | null };
type Imp = { id: string; project_id: string | null; steps: Step[] };
const LABEL: Record<string, string> = { requested: '已請求', planning: '規劃中', needs_input: '等待回答', failed: '失敗', drafted: '完成' };
const env = () => s1Env();
async function ensureRole(request: APIRequestContext, who: Role, role: string): Promise<() => void> {
  const had = (await (await engineLogin(request, who)).ok<{ roles: string[] }>('/me')).roles.includes(role);
  const username = env()[`CC_${who.toUpperCase()}_USERNAME`];
  if (!had) engineAdmin('grant', '--username', username, '--role', role);
  return () => { if (!had) engineAdmin('revoke', '--username', username, '--role', role); };
}
async function importWithBoard(api: EngineApi, name: string): Promise<Imp> {
  const t = (await api.ok<{ items: { id: string; project_path: string; selectable: boolean }[] }>('/imports/targets')).items
    .find((x) => x.project_path === 'cc-sandbox/app2' && x.selectable);
  expect(t, 'app2 selectable').toBeTruthy();
  const started = await api.call<Imp>('POST', '/imports', { data: { repo_target_id: t!.id }, headers: { 'Idempotency-Key': idem() } });
  expect(started.status).toBe(201);
  const board = await api.call<Imp>('PUT', `/imports/${started.body.id}/board`, { data: { mode: 'create', name } });
  expect(board.status).toBe(200);
  return board.body;
}
const specOf = (imp: Imp) => imp.steps.find((s) => s.key === 'spec')!;

// ---------------------------------------------------------------- a planning agent driven by the test (runner protocol)
// engine/cc_engine/api/app.py runner gateway: POST /runner/claim {agent_id} → 200 {attempt_id, epoch, fencing_token, envelope} or 204;
// POST /attempts/{id}/events {events: [{attempt_id, epoch, seq, kind, at, data?}], fencing_token} → 202 (seq 0 must be `started` = ACK;
// a plan attempt may send started / progress / question / finished); POST /attempts/{id}/finish {epoch, fencing_token, exit_code,
// head_sha: null, ...} with an Idempotency-Key → 200 {attempt_state, failure_class}. planning.complete: exit_code ≠ 0 → provider_failed,
// the third failure marks the request failed; a question event + outcome needs_input → needs_input; exit 0 with findings = [one
// document {name, content_markdown, proposal}] → the draft revision (runner/cc_runner/plan.py sends the same shape).
const PLAN_DOC = { name: 'I7-104 現況', content_markdown: '# 現況與下一步\n\n先補 CI 與基本測試。', proposal: { tasks: [
  { key: 'ci', title: '補 CI', priority: 1, capability: 'dev', requirement_ids: ['R1'], depends_on: [] }] } };
const QUESTION = { kind: 'single', prompt: '第一個任務要先補 CI 還是先補測試？', options: [{ key: '1', label: '先補 CI' }, { key: '2', label: '先補測試' }] };
type Lease = { attemptId: string; epoch: number; token: string; seq: number };
type Finished = { attempt_id: string; attempt_state: string; failure_class: string | null };

class PlanAgent {
  private constructor(readonly agent: FleetAgent, private ctx: APIRequestContext, private bearer: string) {}
  /** Its own request context: only the runner token, no user session cookie. */
  static async open(agent: FleetAgent): Promise<PlanAgent> {
    return new PlanAgent(agent, await pwRequest.newContext(), fs.readFileSync(agent.tokenFile, 'utf8').trim());
  }
  async dispose() { await this.ctx.dispose(); }
  private async call(p: string, data: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
    const res = await this.ctx.fetch(`${engineUrl()}/api/v1${p}`, { method: 'POST', data, failOnStatusCode: false,
      headers: { Authorization: `Bearer ${this.bearer}`, ...headers } });
    const text = await res.text();
    let body: unknown = text;
    try { body = text ? JSON.parse(text) : null; } catch { /* kept as text for the message */ }
    return { status: res.status(), body };
  }
  /** Claims until the Engine hands this agent the planning work of `requestId` (and nothing else). */
  async claim(requestId: string): Promise<Lease> {
    const r = await pollUntil(() => this.call('/runner/claim', { agent_id: this.agent.agentId }), (x) => x.status === 200,
      { timeoutMs: 30_000, message: `the plan agent is handed planning request ${requestId}` });
    expect(r.body.envelope?.stage_kind, brief(r.body)).toBe('plan');
    expect(r.body.envelope?.proposal_id, 'the agent got this import\'s own request').toBe(requestId);
    return { attemptId: r.body.attempt_id, epoch: r.body.epoch, token: r.body.fencing_token, seq: 0 };
  }
  async event(l: Lease, kind: string, data?: Record<string, unknown>) {
    const ev = { attempt_id: l.attemptId, epoch: l.epoch, seq: l.seq, kind, at: new Date().toISOString(), ...(data ? { data } : {}) };
    const r = await this.call(`/attempts/${l.attemptId}/events`, { events: [ev], fencing_token: l.token });
    expect(r.status, `event ${kind}: ${brief(r.body)}`).toBe(202);
    l.seq += 1;
  }
  /** The ACK (LEASED → RUNNING): the first event of an attempt. */
  ack(l: Lease) { return this.event(l, 'started', { stage_kind: 'plan' }); }
  async finish(l: Lease, body: Record<string, unknown>): Promise<Finished> {
    const r = await this.call(`/attempts/${l.attemptId}/finish`, { epoch: l.epoch, fencing_token: l.token, head_sha: null, tree_clear: true, ...body },
      { 'Idempotency-Key': idem() });
    expect(r.status, `finish: ${brief(r.body)}`).toBe(200);
    return r.body as Finished;
  }
  /** One failed attempt: claim, ACK, exit 1. */
  async fail(requestId: string) {
    const l = await this.claim(requestId);
    await this.ack(l);
    expect(await this.finish(l, { exit_code: 1 })).toMatchObject({ attempt_state: 'failed', failure_class: 'provider_failed' });
  }
}

/** Planning work of new-project ideas (no project) that other cases left on the shared stack would be handed to any plan agent first
 * (scheduler.claim._plan): the importer (project_creator) rejects it, so this case's agent gets its own request. Cases run one at a
 * time (workers: 1), so nothing of a running case is touched. Same idea as tests/integration_p2/test_imports.py
 * only_this_planning_work, through the API instead of the database. */
async function onlyThisPlanningWork(api: EngineApi, keep: string) {
  const items = (await api.ok<{ items: { id: string; status: string; project_id: string | null; version: number }[] }>('/proposals')).items;
  for (const p of items.filter((x) => x.status === 'planning' && !x.project_id && x.id !== keep)) {
    const r = await api.post(`/proposals/${p.id}/reject`, { expected_version: p.version });
    expect([200, 409], `reject leftover planning work ${p.id}: ${brief(r.body)}`).toContain(r.status);
  }
}

/** Step 7 shows `state` (the page re-reads every 5 s while the AI drafts); while drafting it offers no 「我自己寫」. */
async function expectSpecState(s7: Locator, state: string) {
  await expect(s7.getByTestId('import-spec'), `step 7 shows ${state}`).toHaveAttribute('data-spec-state', state, { timeout: 30_000 });
  await expect(s7.locator('[data-testid="import-spec-progress"] li[data-current="true"]')).toHaveText(LABEL[state]);
  if (['requested', 'planning', 'needs_input'].includes(state)) {
    await expect(s7.getByTestId('import-spec-self'), 'no switching while it drafts').toHaveCount(0);
    await expect(s7.getByTestId('import-spec-ai'), 'no second request while it drafts').toHaveCount(0);
  }
}
const UUID = /^[0-9a-f-]{36}$/;

test('I7-104 | 第 7 步 AI 起草顯示進度與提示，重新整理後接續', {
  annotation: [{ type: 'case_id', description: 'I7-104' }, { type: 'requirement_id', description: 'ADR-0024 I7-001' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  makeRepoAdmin();
  await app2Target(await engineLogin(request, 'viewer'));
  const restore = await ensureRole(request, 'outsider', 'project_creator');
  try {
    const importer = await engineLogin(request, 'outsider');
    const imp = await importWithBoard(importer, `I7-104-${Date.now()}`);
    await webLogin(page, 'outsider');
    await page.goto(`${engineUrl()}/projects/import/${imp.id}`);
    const s7 = page.getByTestId('import-step-7');
    await expect(s7).toHaveAttribute('data-status', 'todo');
    await s7.getByTestId('import-step-7-toggle').click();
    const before = specOf(await importer.ok<Imp>(`/imports/${imp.id}`));
    if (!before.plan_agent_available) await expect(s7.getByTestId('import-spec-hint')).toHaveText(before.hint ?? '');
    await expect(s7.getByTestId('import-spec-ai')).toBeVisible();
    await expect(s7.getByTestId('import-spec-self')).toBeVisible();

    await s7.getByTestId('import-spec-note').fill('先整理現況，下一步補測試');
    await s7.getByTestId('import-spec-ai').click();
    await expect(s7.getByTestId('import-spec')).toHaveAttribute('data-mode', 'ai');
    const after = specOf(await importer.ok<Imp>(`/imports/${imp.id}`));
    expect(after.mode).toBe('ai');
    const check = async (state: string) => {
      await expect(s7.getByTestId('import-spec')).toHaveAttribute('data-spec-state', state);
      await expect(s7.locator('[data-testid="import-spec-progress"] li[data-current="true"]')).toHaveText(LABEL[state]);
      if (['requested', 'planning', 'needs_input'].includes(state)) {
        await expect(s7.getByTestId('import-spec-self'), 'no switching while it drafts').toHaveCount(0);
      }
      if (state === 'failed') {
        await expect(s7.getByTestId('import-spec-ai')).toHaveText('再請 AI 起草一次');
        await expect(s7.getByTestId('import-spec-self')).toHaveText('改成我自己寫');
      }
    };
    // The state can move on its own (a plan agent may pick it up): the page shows whatever the API says at that moment.
    const now = specOf(await importer.ok<Imp>(`/imports/${imp.id}`)).spec_state!;
    if (now !== 'drafted') await check(now);
    await checkpoint(page, info, '01-ai-requested');

    await page.reload();
    await expect(s7, 'steps 2, 4-6 are still open, so step 7 starts collapsed').toHaveAttribute('data-open', 'false');
    await s7.getByTestId('import-step-7-toggle').click();
    const reread = specOf(await importer.ok<Imp>(`/imports/${imp.id}`));
    if (reread.spec_state === 'drafted') await expect(s7).toHaveAttribute('data-status', 'done');
    else await check(reread.spec_state!);
    if (!reread.plan_agent_available && reread.spec_state !== 'failed' && reread.spec_state !== 'drafted') {
      await expect(s7.getByTestId('import-spec-hint')).toHaveText(reread.hint ?? '');
    }
  } finally {
    restore();
  }
});

test('I7-104 | 驅動規劃 agent：已請求、規劃中、等待回答、失敗、重試、完成', {
  annotation: [{ type: 'case_id', description: 'I7-104' }, { type: 'requirement_id', description: 'ADR-0024 I7-001' }],
}, async ({ page, request }, info) => {
  test.setTimeout(300_000);
  makeRepoAdmin();
  await app2Target(await engineLogin(request, 'viewer'));
  const restore = await ensureRole(request, 'outsider', 'project_creator');
  let agent: FleetAgent | undefined;
  let planner: PlanAgent | undefined;
  try {
    const importer = await engineLogin(request, 'outsider');
    const imp = await importWithBoard(importer, `I7-104b-${Date.now()}`);
    const url = `${engineUrl()}/projects/import/${imp.id}`;
    await webLogin(page, 'outsider');
    await page.goto(url);
    const s7 = page.getByTestId('import-step-7');
    await s7.getByTestId('import-step-7-toggle').click();
    const before = specOf(await importer.ok<Imp>(`/imports/${imp.id}`));
    expect(before.plan_agent_available, 'no plan agent on the new project yet').toBe(false);
    await expect(s7.getByTestId('import-spec-hint')).toHaveText(before.hint ?? '');

    // 已請求：這時專案還沒有規劃 agent，誰都領不到（排程器也不會），狀態一定是「已請求」
    await s7.getByTestId('import-spec-ai').click();
    await expectSpecState(s7, 'requested');
    const requested = specOf(await importer.ok<Imp>(`/imports/${imp.id}`));
    const rid = requested.request_id!;
    expect(rid).toMatch(UUID);
    await expect(s7.getByTestId('import-spec-hint'), 'requested with no plan agent: the hint stays').toHaveText(requested.hint ?? '');
    await onlyThisPlanningWork(importer, rid);
    agent = registerFleetAgent(tmpDir('i7-104'), 'codex-ai02', [imp.project_id!], ['plan']);
    planner = await PlanAgent.open(agent);
    expect(specOf(await importer.ok<Imp>(`/imports/${imp.id}`)).plan_agent_available, 'the plan agent counts').toBe(true);
    await expect(s7.getByTestId('import-spec-hint'), 'the page re-reads while it drafts: the hint is gone')
      .toHaveCount(0, { timeout: 20_000 });

    // 規劃中：agent 領取並 ACK
    let lease = await planner.claim(rid);
    await planner.ack(lease);
    await expectSpecState(s7, 'planning');
    expect(specOf(await importer.ok<Imp>(`/imports/${imp.id}`)).spec_state).toBe('planning');
    await checkpoint(page, info, '02-planning');

    // 等待回答：agent 問一個問題並以 needs_input 結束
    await planner.event(lease, 'question', QUESTION);
    expect(await planner.finish(lease, { exit_code: 0, outcome: 'needs_input' })).toMatchObject({ attempt_state: 'succeeded', failure_class: null });
    await expectSpecState(s7, 'needs_input');
    const link = s7.getByTestId('import-spec-proposal');
    await expect(link).toHaveAttribute('href', new RegExp(`/proposals/${rid}$`));
    await checkpoint(page, info, '03-needs-input');
    await link.click();
    await expect(page).toHaveURL(new RegExp(`/proposals/${rid}$`));
    const asked = await importer.ok<{ status: string; version: number; question: { prompt: string } | null }>(`/proposals/${rid}`);
    expect(asked.status).toBe('needs_input');
    expect(asked.question?.prompt).toBe(QUESTION.prompt);
    const answered = await importer.post(`/proposals/${rid}/answer`, { expected_version: asked.version, selected: ['1'] });
    expect(answered.status, `answer: ${brief(answered.body)}`).toBe(200);
    expect(answered.body.status, 'answered → planning again').toBe('planning');
    await page.goto(url);
    await s7.getByTestId('import-step-7-toggle').click();
    await expect(s7.getByTestId('import-spec')).toHaveAttribute('data-spec-state', /^(requested|planning)$/, { timeout: 30_000 });

    // 失敗：三次失敗後請求標為 failed（planning.complete: failures >= 2 → terminal）
    for (let i = 0; i < 3; i++) await planner.fail(rid);
    const failed = specOf(await importer.ok<Imp>(`/imports/${imp.id}`));
    expect(failed).toMatchObject({ status: 'todo', spec_state: 'failed', mode: 'ai', request_id: rid });
    await expectSpecState(s7, 'failed');
    await expect(s7.getByTestId('import-spec-ai')).toHaveText('再請 AI 起草一次');
    await expect(s7.getByTestId('import-spec-self')).toHaveText('改成我自己寫');
    await checkpoint(page, info, '04-failed');

    // 重試：新的請求
    await s7.getByTestId('import-spec-ai').click();
    const retried = await pollUntil(() => importer.ok<Imp>(`/imports/${imp.id}`),
      (v) => !!specOf(v).request_id && specOf(v).request_id !== rid && specOf(v).spec_state !== 'failed',
      { timeoutMs: 15_000, message: 'asking again queues a new planning request' });
    const rid2 = specOf(retried).request_id!;
    expect(rid2).toMatch(UUID);
    await expect(s7.getByTestId('import-spec')).toHaveAttribute('data-spec-state', /^(requested|planning)$/, { timeout: 30_000 });
    await expect(s7.getByTestId('import-spec-self'), 'no switching while it drafts').toHaveCount(0);
    await onlyThisPlanningWork(importer, rid2);

    // 完成：agent 交出合格的規格草稿
    lease = await planner.claim(rid2);
    await planner.ack(lease);
    expect(await planner.finish(lease, { exit_code: 0, findings: [PLAN_DOC] })).toMatchObject({ attempt_state: 'succeeded', failure_class: null });
    await expect(s7, 'step 7 is done once the draft exists').toHaveAttribute('data-status', 'done', { timeout: 30_000 });
    await expect(s7.getByTestId('import-spec-drafted')).toBeVisible();
    const done = specOf(await importer.ok<Imp>(`/imports/${imp.id}`));
    expect(done).toMatchObject({ status: 'done', spec_state: 'drafted', mode: 'ai', request_id: rid2 });
    expect(done.revision_id, 'the draft revision is named on the step').toMatch(UUID);
    const rev = await importer.ok<{ author_kind: string; author_agent_id: string | null; status: string }>(`/spec-revisions/${done.revision_id}`);
    expect(rev).toMatchObject({ author_kind: 'agent', author_agent_id: agent.agentId, status: 'draft' });
    await checkpoint(page, info, '05-drafted');
  } finally {
    await page.goto('about:blank');   // no page still polling as outsider when the borrowed role is taken back
    await planner?.dispose();
    if (agent) engineAdmin('agent-state', '--agent-id', agent.agentId, '--state', 'disabled');
    restore();
  }
});

test('I7-104 | 補充說明含敏感資料被擋；AI 起草失敗後改成我自己寫', {
  annotation: [{ type: 'case_id', description: 'I7-104' }, { type: 'requirement_id', description: 'ADR-0024 I7-001' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(240_000);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 422/,
    'the note that looks like an access key is refused by the Engine on purpose (422 secret_detected)');
  makeRepoAdmin();
  await app2Target(await engineLogin(request, 'viewer'));
  const restore = await ensureRole(request, 'outsider', 'project_creator');
  let agent: FleetAgent | undefined;
  let planner: PlanAgent | undefined;
  try {
    const importer = await engineLogin(request, 'outsider');
    const imp = await importWithBoard(importer, `I7-104c-${Date.now()}`);
    await webLogin(page, 'outsider');
    await page.goto(`${engineUrl()}/projects/import/${imp.id}`);
    const s7 = page.getByTestId('import-step-7');
    await s7.getByTestId('import-step-7-toggle').click();

    // 敏感的補充說明：Engine 擋下（planning.check_text → 422 secret_detected），欄位清空，什麼都沒記錄
    const fakeKey = `AKIA${'IOSFODNN7EXAMPLE'}`;   // the AWS documentation's example key id: matches the Engine's AKIA[0-9A-Z]{16} rule
    const note = s7.getByTestId('import-spec-note');
    await note.fill(`部署用的 key：${fakeKey}`);
    await s7.getByTestId('import-spec-ai').click();
    await expect(s7.getByTestId('import-spec-error')).toContainText('敏感');
    await expect(s7.getByTestId('import-spec-error')).not.toContainText(fakeKey);
    await expect(note, 'the sensitive text does not stay on the page').toHaveValue('');
    const refused = specOf(await importer.ok<Imp>(`/imports/${imp.id}`));
    expect(refused.mode, 'nothing was recorded').toBeNull();
    expect(refused.request_id ?? null).toBeNull();
    await expect(s7.getByTestId('import-spec')).toHaveAttribute('data-mode', '');
    await checkpoint(page, info, '06-sensitive-note');

    // 請 AI 起草（不填說明）→ 三次失敗
    await s7.getByTestId('import-spec-ai').click();
    await expectSpecState(s7, 'requested');
    const rid = specOf(await importer.ok<Imp>(`/imports/${imp.id}`)).request_id!;
    expect(rid).toMatch(UUID);
    await onlyThisPlanningWork(importer, rid);
    agent = registerFleetAgent(tmpDir('i7-104'), 'codex-ai02', [imp.project_id!], ['plan']);
    planner = await PlanAgent.open(agent);
    for (let i = 0; i < 3; i++) await planner.fail(rid);
    await expectSpecState(s7, 'failed');

    // 改成我自己寫：取消什麼都不送，確認後完成
    await expect(s7.getByTestId('import-spec-self')).toHaveText('改成我自己寫');
    await s7.getByTestId('import-spec-self').click();
    await expect(s7.getByTestId('import-spec-self-confirm')).toBeVisible();
    await s7.getByTestId('import-spec-self-confirm-no').click();
    await expect(s7.getByTestId('import-spec-self-confirm')).toHaveCount(0);
    expect(specOf(await importer.ok<Imp>(`/imports/${imp.id}`)), 'a cancelled confirmation sends nothing')
      .toMatchObject({ status: 'todo', mode: 'ai', spec_state: 'failed' });
    await s7.getByTestId('import-spec-self').click();
    await s7.getByTestId('import-spec-self-confirm-yes').click();
    await expect(s7).toHaveAttribute('data-status', 'done');
    await expect(s7.getByTestId('import-spec')).toHaveAttribute('data-mode', 'self');
    await expect(s7.getByTestId('import-spec-self')).toContainText('你選擇自己寫');
    expect(specOf(await importer.ok<Imp>(`/imports/${imp.id}`))).toMatchObject({ status: 'done', mode: 'self' });
    await checkpoint(page, info, '07-failed-then-self');
  } finally {
    await page.goto('about:blank');
    await planner?.dispose();
    if (agent) engineAdmin('agent-state', '--agent-id', agent.agentId, '--state', 'disabled');
    restore();
  }
});
