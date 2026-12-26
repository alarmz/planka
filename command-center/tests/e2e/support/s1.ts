// S1 black-box seams (ADR-0010). TypeScript mirror of tools/cc_testkit (env.py, stack.py, dbq.py).
// Tests talk only to external interfaces: Planka API/UI, Engine API (/api/v1), Command Center web, control
// scripts (argv + exit code), and the read-only Engine DB role. Never import Engine internals; never mock.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, request, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { plankaAdminToken, type ConsoleGuard } from './fixtures';

export const ROOT = path.resolve(__dirname, '../../..');

// ---------------------------------------------------------------- env (ADR-0010 §1)
export type S1Env = Record<string, string>;
let cachedEnv: S1Env | undefined;

export function envFilePath(): string {
  return process.env.CC_ENV_FILE ?? path.join(ROOT, '.state', 's1.env');
}

/** Load `.state/s1.env` (or CC_ENV_FILE). Never prints values. Missing file = RED reason "stack not provisioned". */
export function s1Env(): S1Env {
  if (cachedEnv) return cachedEnv;
  const f = envFilePath();
  if (!fs.existsSync(f)) {
    throw new Error(`S1 stack not provisioned: ${path.basename(f)} not found (run scripts/env-up.sh with CC_STAGE=S1)`);
  }
  const env: S1Env = {};
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    if (!line.includes('=') || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    env[line.slice(0, i)] = line.slice(i + 1);
  }
  const stack = env.CC_STACK_NAME ?? '';
  if (!/^ccs[0-9][a-z0-9]*$/.test(stack)) throw new Error(`refusing non-test stack name ${JSON.stringify(stack)}`);
  for (const k of ['CC_ENGINE_URL', 'CC_PLANKA_URL', 'CC_ADMIN_EMAIL', 'CC_ADMIN_PASSWORD', 'CC_WEBHOOK_TOKEN',
    'CC_OPERATOR_USERNAME', 'CC_OPERATOR_PASSWORD', 'CC_OUTSIDER_USERNAME', 'CC_OUTSIDER_PASSWORD', 'CC_ENGINE_RO_DSN']) {
    if (!env[k]) throw new Error(`S1 stack not provisioned: ${path.basename(f)} lacks ${k}`);
  }
  cachedEnv = env;
  return env;
}
export const engineUrl = () => s1Env().CC_ENGINE_URL.replace(/\/$/, '');
export const plankaUrl = () => s1Env().CC_PLANKA_URL.replace(/\/$/, '');
export const idem = () => `test-${randomUUID()}`;

// ---------------------------------------------------------------- polling
export type PollOpts = { timeoutMs: number; intervalMs?: number; message: string };
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const brief = (v: unknown) => { try { return JSON.stringify(v)?.slice(0, 600); } catch { return String(v); } };

/** Bounded poll: resolves with the first value satisfying `predicate`, else throws with the last value/error. */
export async function pollUntil<T>(fn: () => Promise<T>, predicate: (v: T) => boolean, opts: PollOpts): Promise<T> {
  const deadline = Date.now() + opts.timeoutMs;
  let last: { value?: T; error?: string } = {};
  for (;;) {
    try {
      const value = await fn();
      if (predicate(value)) return value;
      last = { value };
    } catch (e) {
      last = { error: (e as Error).message.split('\n')[0] };
    }
    if (Date.now() >= deadline) {
      throw new Error(`timeout after ${opts.timeoutMs}ms: ${opts.message}; last ${last.error ? `error: ${last.error}` : `value: ${brief(last.value)}`}`);
    }
    await delay(opts.intervalMs ?? 1000);
  }
}

/** Bounded observation window: `predicate` must hold on every sample for `durationMs` (stability, not a sleep). */
export async function observeFor<T>(fn: () => Promise<T>, predicate: (v: T) => boolean,
  opts: { durationMs: number; intervalMs?: number; message: string }): Promise<T> {
  const end = Date.now() + opts.durationMs;
  let value: T;
  let samples = 0;
  do {
    value = await fn();
    samples++;
    if (!predicate(value)) throw new Error(`${opts.message}: violated after ${samples} sample(s); value: ${brief(value)}`);
    if (Date.now() >= end) break;
    await delay(opts.intervalMs ?? 1000);
  } while (Date.now() <= end);
  return value;
}

// ---------------------------------------------------------------- scripts (ADR-0010 §2)
export function runScript(name: string, args: string[], timeoutMs = 120_000): string {
  s1Env(); // never touch scripts against an unprovisioned or non-test stack
  try {
    return execFileSync('bash', [path.join(ROOT, 'scripts', name), ...args], {
      cwd: ROOT, encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CC_ENV_FILE: envFilePath(), CC_STAGE: 'S1' },
    });
  } catch (e) {
    const err = e as { status?: number | null; stderr?: string; message: string };
    throw new Error(`scripts/${name} ${args[0] ?? ''} failed rc=${err.status ?? 'n/a'}: ${(err.stderr ?? err.message).slice(-800)}`);
  }
}

function lastJsonLine(out: string, what: string): Record<string, unknown> {
  const lines = out.trim().split('\n').filter(Boolean);
  if (!lines.length) throw new Error(`${what}: no stdout JSON`);
  return JSON.parse(lines[lines.length - 1]);
}

/** `scripts/engine-admin.sh <sub> ...` → its single-line JSON output. */
export function engineAdmin(sub: string, ...args: string[]): Record<string, unknown> {
  return lastJsonLine(runScript('engine-admin.sh', [sub, ...args]), `engine-admin ${sub}`);
}

export function engineCtl(action: 'stop' | 'start' | 'status'): { engine?: 'up' | 'down' } {
  const out = runScript('engine-ctl.sh', [action], 180_000);
  return action === 'status' ? (lastJsonLine(out, 'engine-ctl status') as { engine: 'up' | 'down' }) : {};
}

export function runnerCtl(args: string[]): string {
  return runScript('runner-ctl.sh', args, 60_000);
}

export type Agent = { agentId: string; tokenFile: string };
/** Register a real runner identity allowed on `projectId` only (Agent.allowed_projects, deny by default);
 * the token goes to a 0600 file, never stdout. */
export function registerAgent(tokenFile: string, projectId: string, unixUser = 'claude-ai01', provider: 'claude' | 'codex' = 'claude'): Agent {
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  const out = engineAdmin('register-agent', '--unix-user', unixUser, '--provider', provider, '--capability', 'dev',
    '--project-id', projectId, '--token-out', tokenFile);
  const agentId = String(out.agent_id ?? '');
  if (!agentId) throw new Error('register-agent returned no agent_id');
  if (!fs.existsSync(tokenFile)) throw new Error('register-agent did not write the token file');
  expect(fs.statSync(tokenFile).mode & 0o077, 'runner token file must be 0600').toBe(0);
  return { agentId, tokenFile };
}

export function startRunner(agent: Agent, scenario: string, barrier?: string) {
  runnerCtl(['start', '--agent-id', agent.agentId, '--token-file', agent.tokenFile, '--scenario', scenario,
    ...(barrier ? ['--barrier', barrier] : []), '--dialect', 'claude']);
}
export function stopRunner(agent: Agent) {
  runnerCtl(['stop', '--agent-id', agent.agentId]);
}

// ---------------------------------------------------------------- read-only DB (ADR-0010 §5)
/** Read-only Engine DB query via `python -m cc_testkit.dbq` (role cc_engine_ro). SELECT/WITH only. */
export function dbq<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
  if (!/^\s*(select|with)\b/i.test(sql)) throw new Error('dbq is read-only: SELECT/WITH only');
  s1Env();
  // Specs use $1..$n placeholders; psycopg uses %s. Escape literal % first, then map $n -> %s with params reordered.
  const ordered: unknown[] = [];
  const pySql = sql.replace(/%/g, '%%').replace(/\$(\d+)/g, (_m, n: string) => { ordered.push(params[Number(n) - 1]); return '%s'; });
  try {
    const out = execFileSync(path.join(ROOT, '.venv/bin/python'), ['-m', 'cc_testkit.dbq', pySql, JSON.stringify(ordered)], {
      cwd: ROOT, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONPATH: 'tools', CC_ENV_FILE: envFilePath() },
    });
    return JSON.parse(out) as T[];
  } catch (e) {
    const err = e as { stderr?: string; message: string };
    throw new Error(`dbq failed: ${(err.stderr ?? err.message).split('\n').filter(Boolean).slice(-1)[0] ?? 'unknown'}`);
  }
}
export const dbCount = (sql: string, params: unknown[] = []) => Number(dbq<{ n: number }>(sql, params)[0]?.n ?? NaN);

// ---------------------------------------------------------------- Engine API (contracts/openapi/engine-v1.yaml)
export type Resp<T = any> = { status: number; body: T };
export type Task = { id: string; project_id: string; planka_card_id: string | null; state: string; version: number;
  approval_id: string | null; [k: string]: unknown };
export type Attempt = { id: string; task_id: string; stage_kind: string; seq: number; agent_id: string | null; state: string;
  lease_active?: boolean; exit_code?: number | null };

export class EngineApi {
  constructor(readonly ctx: APIRequestContext) {}
  async call<T = any>(method: string, p: string, opts: { data?: unknown; idempotent?: boolean; headers?: Record<string, string> } = {}): Promise<Resp<T>> {
    const url = `${engineUrl()}/api/v1${p}`;
    const headers = { ...(opts.idempotent ? { 'Idempotency-Key': idem() } : {}), ...(opts.headers ?? {}) };
    let res;
    try {
      res = await this.ctx.fetch(url, { method, headers, data: opts.data, failOnStatusCode: false });
    } catch (e) {
      throw new Error(`Engine API unreachable: ${method} ${url}: ${(e as Error).message.split('\n')[0]}`);
    }
    const text = await res.text();
    let body: unknown = text;
    try { body = text ? JSON.parse(text) : null; } catch { /* non-JSON body kept as text for the assertion message */ }
    return { status: res.status(), body: body as T };
  }
  get<T = any>(p: string) { return this.call<T>('GET', p); }
  post<T = any>(p: string, data: unknown, idempotent = true) { return this.call<T>('POST', p, { data, idempotent }); }
  async ok<T = any>(p: string): Promise<T> {
    const r = await this.get<T>(p);
    expect(r.status, `GET /api/v1${p} -> ${r.status} ${brief(r.body)}`).toBe(200);
    return r.body;
  }
  task(id: string) { return this.ok<Task>(`/tasks/${id}`); }
  async attempts(taskId: string) { return (await this.ok<{ items: Attempt[] }>(`/tasks/${taskId}/attempts`)).items; }
}

export type Role = 'operator' | 'outsider' | 'owner' | 'viewer';  // owner/viewer: ADR-0012 §1
function creds(role: Role) {
  const e = s1Env();
  return { username: e[`CC_${role.toUpperCase()}_USERNAME`], password: e[`CC_${role.toUpperCase()}_PASSWORD`] };
}

/** Independent Command Center login (POST /auth/login sets cc_session on the given request context). */
export async function engineLogin(ctx: APIRequestContext, role: Role): Promise<EngineApi> {
  const api = new EngineApi(ctx);
  const r = await api.call('POST', '/auth/login', { data: creds(role) });
  expect(r.status, `engine login as ${role}: HTTP ${r.status}`).toBe(200);
  return api;
}

/** Command Center web login through the real form (ADR-0010 §7 `login-form`). */
export async function webLogin(page: Page, role: Role) {
  const c = creds(role);
  await page.goto(`${engineUrl()}/login`);
  const form = page.getByTestId('login-form');
  await expect(form, 'Command Center login form').toBeVisible();
  await form.getByRole('textbox').first().fill(c.username);
  await form.locator('input[type=password]').fill(c.password);
  await form.getByRole('button').first().click();
  await expect(page, 'left /login after a valid login').not.toHaveURL(/\/login(\?|$)/);
}
export const taskPageUrl = (projectId: string, taskId: string) => `${engineUrl()}/projects/${projectId}/tasks/${taskId}`;

/** SPEC §3.1 four-eyes (internal review S2): a task is approved by the Project Owner, never by its author. The owner gets an
 *  owner grant on the project and its own request context (its own cc_session), so the caller's session is untouched. */
let ownerCtx: Promise<EngineApi> | undefined;
export async function approveAsOwner(projectId: string, approvalId: string) {
  engineAdmin('grant', '--username', s1Env().CC_OWNER_USERNAME, '--project-id', projectId, '--role', 'owner');
  const signIn = () => request.newContext().then((ctx) => engineLogin(ctx, 'owner'));
  ownerCtx ??= signIn();
  let owner = await ownerCtx;
  // The session is kept for the whole run, and the Engine ends an account's sessions when one of its global roles is taken
  // away (a case that lends the owner a role and takes it back does that): sign in again instead of failing here.
  if ((await owner.get('/me')).status === 401) {
    ownerCtx = signIn();
    owner = await ownerCtx;
  }
  const appr = await owner.ok<{ digest: string; version: number }>(`/approvals/${approvalId}`);
  const r = await owner.post(`/approvals/${approvalId}/decision`, { decision: 'approve', digest: appr.digest, expected_version: appr.version });
  expect(r.status, `owner approve HTTP ${r.status} ${brief(r.body)}`).toBe(200);
}

/** ADR-0010 §3 steps 1-3: create (DRAFT) → submit (WAIT_APPROVAL) → approve (HOLD); waits for the projection card id. */
export async function approvedTask(op: EngineApi, projectId: string, title: string, capability = 'dev'): Promise<Task> {
  const t0 = await draftTask(op, projectId, title, capability);
  let r = await op.post(`/tasks/${t0.id}/commands`, { command: 'submit', expected_version: t0.version });
  expect(r.status, `submit HTTP ${r.status} ${brief(r.body)}`).toBe(200);
  const t1 = await op.task(t0.id);
  expect(t1.state, 'submitted task is WAIT_APPROVAL').toBe('WAIT_APPROVAL');
  expect(t1.approval_id, 'submit created an approval').toBeTruthy();
  const appr = await op.ok<{ digest: string; version: number; decision: string; subject: string }>(`/approvals/${t1.approval_id}`);
  expect(appr.subject).toBe(`task:${t0.id}`);
  expect(appr.decision).toBe('pending');
  await approveAsOwner(projectId, t1.approval_id!);
  return pollUntil(() => op.task(t0.id), (t) => t.state === 'HOLD' && !!t.planka_card_id,
    { timeoutMs: 30_000, message: `approved task ${t0.id} should be HOLD with planka_card_id (ADR-0010 §3)` });
}

export async function draftTask(op: EngineApi, projectId: string, title: string, capability = 'dev'): Promise<Task> {
  const r = await op.post<Task>(`/projects/${projectId}/tasks`, { title, capability, acceptance_policy: 's1-default' });
  expect(r.status, `create task HTTP ${r.status} ${brief(r.body)}`).toBe(201);
  expect(r.body.state).toBe('DRAFT');
  return r.body;
}

/** Explicit release (HOLD → READY) through the command API. */
export async function releaseTask(op: EngineApi, task: Task): Promise<Task> {
  const cur = await op.task(task.id);
  const r = await op.post(`/tasks/${task.id}/commands`, { command: 'ready', expected_version: cur.version });
  expect(r.status, `ready HTTP ${r.status} ${brief(r.body)}`).toBe(200);
  return op.task(task.id);
}

/** Planka list a managed card must be projected to for a task state (ADR-0010 §3 step 6). */
export type ListKey = 'backlog' | 'ready' | 'running' | 'review' | 'done';
export function projectedList(state: string): ListKey {
  if (['DRAFT', 'WAIT_APPROVAL', 'HOLD', 'BLOCKED'].includes(state)) return 'backlog';
  if (state === 'READY') return 'ready';
  if (['LEASED', 'RUNNING', 'CANCEL_REQUESTED', 'RECOVERY_PENDING'].includes(state)) return 'running';
  if (state === 'DONE') return 'done';
  return 'review';
}

// ---------------------------------------------------------------- webhook (ADR-0010 §4)
export async function replayWebhook(ctx: APIRequestContext, body: Buffer, bearer?: string): Promise<number> {
  const url = `${engineUrl()}/api/v1/integrations/planka/webhook`;
  try {
    const res = await ctx.fetch(url, {
      method: 'POST', data: body, failOnStatusCode: false,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer ?? s1Env().CC_WEBHOOK_TOKEN}` },
    });
    return res.status();
  } catch (e) {
    throw new Error(`Engine API unreachable: POST ${url}: ${(e as Error).message.split('\n')[0]}`);
  }
}

/** canonical_json for the inbox dedup key: sorted keys, no whitespace, UTF-8 (RFC 8785 style for this payload class). */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
}
export const dedupKey = (body: unknown) => createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');

// ---------------------------------------------------------------- Planka (S1 instance at CC_PLANKA_URL)
export class PlankaS1 {
  private constructor(private ctx: APIRequestContext, private token: string) {}
  static async login(ctx: APIRequestContext): Promise<PlankaS1> {
    const e = s1Env();
    process.env.CC_STACK_NAME = e.CC_STACK_NAME;
    return new PlankaS1(ctx, await plankaAdminToken(ctx, plankaUrl(), e.CC_ADMIN_EMAIL, e.CC_ADMIN_PASSWORD));
  }
  private h() { return { Authorization: `Bearer ${this.token}` }; }
  async raw(method: string, p: string, data?: unknown) {
    return this.ctx.fetch(`${plankaUrl()}${p}`, { method, headers: this.h(), data, failOnStatusCode: false });
  }
  async req(method: string, p: string, data?: unknown) {
    const res = await this.raw(method, p, data);
    expect(res.ok(), `Planka ${method} ${p} -> ${res.status()}`).toBeTruthy();
    return res.json();
  }
  get(p: string) { return this.req('GET', p); }
  post(p: string, data: unknown) { return this.req('POST', p, data); }
  patch(p: string, data: unknown) { return this.req('PATCH', p, data); }

  async me(): Promise<{ id: string; [k: string]: unknown }> { return (await this.get('/api/users/me')).item; }
  async card(id: string): Promise<{ id: string; name: string; listId: string; boardId: string; updatedAt: string | null; [k: string]: unknown }> {
    return (await this.get(`/api/cards/${id}`)).item;
  }
  async boardCards(boardId: string): Promise<{ id: string; name: string; listId: string }[]> {
    return (await this.get(`/api/boards/${boardId}`)).included.cards;
  }
  async comments(cardId: string): Promise<{ id: string; text: string; userId: string; createdAt: string }[]> {
    return (await this.get(`/api/cards/${cardId}/comments`)).items;
  }
  async actions(cardId: string): Promise<{ id: string; type: string; userId: string | null; createdAt: string }[]> {
    return (await this.get(`/api/cards/${cardId}/actions`)).items;
  }
  async createCard(listId: string, name: string) {
    return (await this.post(`/api/lists/${listId}/cards`, { type: 'project', name, position: 65536 })).item as { id: string; name: string; listId: string };
  }
}

export type Seeded = { plankaProjectId: string; boardId: string; lists: Record<ListKey, string>; projectId: string; bindingId: string };

/** Planka project/board with the five mapped lists, bound to an Engine project and granted to cc_operator. */
export async function seedBoard(ctx: APIRequestContext, label: string): Promise<Seeded> {
  const env = s1Env();
  const pk = await PlankaS1.login(ctx);
  const proj = (await pk.post('/api/projects', { type: 'private', name: `${label} 專案` })).item;
  const board = (await pk.post(`/api/projects/${proj.id}/boards`, { name: `${label} 看板`, position: 65536 })).item;
  const keys: ListKey[] = ['backlog', 'ready', 'running', 'review', 'done'];
  const lists = {} as Record<ListKey, string>;
  for (const [i, k] of keys.entries()) {
    lists[k] = (await pk.post(`/api/boards/${board.id}/lists`, { type: 'active', name: k[0].toUpperCase() + k.slice(1), position: 65536 * (i + 1) })).item.id;
  }
  const bound = engineAdmin('bind-board', '--planka-board-id', board.id, '--list-mapping', JSON.stringify(lists));
  const projectId = String(bound.project_id ?? '');
  expect(projectId, 'bind-board returned project_id').toBeTruthy();
  const granted = engineAdmin('grant', '--username', env.CC_OPERATOR_USERNAME, '--project-id', projectId, '--role', 'operator');
  expect(granted.granted, 'grant operator').toBe(true);
  return { plankaProjectId: proj.id, boardId: board.id, lists, projectId, bindingId: String(bound.binding_id ?? '') };
}

// ---------------------------------------------------------------- Planka UI
/** Planka UI login on the S1 instance (absolute URL; same flow as fixtures.uiLogin). */
export async function plankaUiLogin(page: Page) {
  const e = s1Env();
  await page.goto(`${plankaUrl()}/`);
  await page.getByLabel('郵箱或使用者名稱').or(page.getByRole('textbox').first()).first().fill(e.CC_ADMIN_EMAIL);
  await page.locator('input[type=password]').fill(e.CC_ADMIN_PASSWORD);
  await page.getByRole('button', { name: '登入' }).click();
  const terms = page.getByRole('button', { name: '繼續' });
  const home = page.getByRole('button', { name: '創建專案' }).first();
  await expect(terms.or(home)).toBeVisible();
  if (await terms.isVisible()) {
    const boxes = page.locator('.ui.checkbox');
    for (let i = 0; i < (await boxes.count()); i++) await boxes.nth(i).click();
    await terms.click();
  }
  await expect(home).toBeVisible();
}
export const boardUrl = (boardId: string) => `${plankaUrl()}/boards/${boardId}`;
export const uiList = (page: Page, listId: string): Locator => page.locator(`[data-rbd-draggable-id="list:${listId}"]`);
export const uiCard = (page: Page, cardId: string): Locator => page.locator(`[data-rbd-drag-handle-draggable-id="card:${cardId}"]`);
export const uiCardIn = (page: Page, listId: string, cardId: string): Locator =>
  uiList(page, listId).locator(`[data-rbd-drag-handle-draggable-id="card:${cardId}"]`);

/** Route console errors of an extra page into the test's consoleGuard (SPEC §9.3 applies to every page). */
export function guardPage(p: Page, guard: ConsoleGuard, label: string) {
  p.on('console', (m) => { if (m.type() === 'error') guard.errors.push(`console[${label}]: ${m.text()}`); });
  p.on('pageerror', (e) => guard.errors.push(`pageerror[${label}]: ${e.message}`));
}

// ---------------------------------------------------------------- S0 evidence (C1-008)
export type S0Manifest = { run_id: string; commit_sha: string; candidate_sha: string | null; verdict: string;
  results: { case_id: string; status: string }[]; [k: string]: unknown };
/** Newest real S0 run directory (by manifest mtime) under artifacts/command-center/S0. */
export function newestS0Run(): { dir: string; manifest: S0Manifest } {
  const base = path.join(ROOT, 'artifacts/command-center/S0');
  if (!fs.existsSync(base)) throw new Error(`no S0 runs under ${path.relative(ROOT, base)}`);
  const found: { dir: string; mtime: number }[] = [];
  const visit = (d: string, depth: number) => {
    if (fs.existsSync(path.join(d, 'manifest.json'))) found.push({ dir: d, mtime: fs.statSync(path.join(d, 'manifest.json')).mtimeMs });
    if (depth === 0) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) if (e.isDirectory()) visit(path.join(d, e.name), depth - 1);
  };
  visit(base, 2);
  if (!found.length) throw new Error('no S0 run with manifest.json under artifacts/command-center/S0');
  found.sort((a, b) => b.mtime - a.mtime);
  const dir = found[0].dir;
  return { dir, manifest: JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) };
}
