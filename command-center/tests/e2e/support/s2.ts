// S2 test kit (ADR-0011): fleet, injected clock, partition, recovery. Same seams discipline as s1.ts:
// public API, Command Center web, control scripts, read-only DB, real processes. Never imports Engine code.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from '@playwright/test';
import { brief, dbq, EngineApi, engineAdmin, pollUntil, runScript, s1Env, Task } from './s1';

export const AGENT_USERS = ['claude-ai01', 'claude-ai02', 'claude-mis', 'claude-alarmchang',
  'codex-ai01', 'codex-ai02', 'codex-mis', 'codex-alarmchang'] as const;
export const providerOf = (u: string): 'claude' | 'codex' => (u.startsWith('codex') ? 'codex' : 'claude');

export type TaskOpts = { priority?: number; capability?: string; pinned_agent?: string | null; retry_budget?: number;
  deadlines?: { inactivity_s?: number; total_s?: number } };

/** create (DRAFT) → submit → approve (HOLD) → ready (READY), with the S2 task options of ADR-0011 §3/§5. */
export async function readyTask(op: EngineApi, projectId: string, title: string, opts: TaskOpts = {}): Promise<Task> {
  const t = await heldTask(op, projectId, title, opts);
  const r = await op.post(`/tasks/${t.id}/commands`, { command: 'ready', expected_version: t.version });
  expect(r.status, `ready HTTP ${r.status} ${brief(r.body)}`).toBe(200);
  return op.task(t.id);
}

export async function heldTask(op: EngineApi, projectId: string, title: string, opts: TaskOpts = {}): Promise<Task> {
  const { capability = 'dev', ...rest } = opts;
  let r = await op.post<Task>(`/projects/${projectId}/tasks`, { title, capability, acceptance_policy: 's1-default', ...rest });
  expect(r.status, `create task HTTP ${r.status} ${brief(r.body)}`).toBe(201);
  const t0 = r.body;
  r = await op.post(`/tasks/${t0.id}/commands`, { command: 'submit', expected_version: t0.version });
  expect(r.status, `submit HTTP ${r.status} ${brief(r.body)}`).toBe(200);
  const t1 = await op.task(t0.id);
  const appr = await op.ok<{ digest: string; version: number }>(`/approvals/${t1.approval_id}`);
  r = await op.post(`/approvals/${t1.approval_id}/decision`, { decision: 'approve', digest: appr.digest, expected_version: appr.version });
  expect(r.status, `approve HTTP ${r.status} ${brief(r.body)}`).toBe(200);
  return pollUntil(() => op.task(t0.id), (t) => t.state === 'HOLD', { timeoutMs: 30_000, message: `task ${t0.id} approved → HOLD` });
}

export async function command(op: EngineApi, taskId: string, cmd: string, extra: Record<string, unknown> = {}) {
  const cur = await op.task(taskId);
  return op.post(`/tasks/${taskId}/commands`, { command: cmd, expected_version: cur.version, ...extra });
}

// ---------------------------------------------------------------- agents / runners (ADR-0011 §4, §8, §10)
export type FleetAgent = { agentId: string; tokenFile: string; unixUser: string };

export function tmpDir(label: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `cc-${label}-`));
}

export function registerFleetAgent(dir: string, unixUser: string, projectIds: string[], capabilities = ['dev']): FleetAgent {
  const tokenFile = path.join(dir, `${unixUser}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}.token`);
  const out = engineAdmin('register-agent', '--unix-user', unixUser, '--provider', providerOf(unixUser),
    ...capabilities.flatMap((c) => ['--capability', c]), ...projectIds.flatMap((p) => ['--project-id', p]), '--token-out', tokenFile);
  const agentId = String(out.agent_id ?? '');
  expect(agentId, 'register-agent returned agent_id').toMatch(/^[0-9a-f-]{36}$/);
  expect(fs.statSync(tokenFile).mode & 0o077, 'runner token file must be 0600').toBe(0);
  return { agentId, tokenFile, unixUser };
}

export type RunnerOpts = { barrier?: string; viaProxy?: boolean; fakeEnv?: Record<string, string>; graceS?: number; trace?: string };

export function startFleetRunner(a: FleetAgent, scenario: string, o: RunnerOpts = {}) {
  const args = ['start', '--agent-id', a.agentId, '--token-file', a.tokenFile, '--scenario', scenario, '--dialect', providerOf(a.unixUser)];
  if (o.barrier) args.push('--barrier', o.barrier);
  if (o.viaProxy) args.push('--via-proxy');
  if (o.trace) args.push('--fake-trace', o.trace);
  if (o.graceS !== undefined) args.push('--grace-s', String(o.graceS));
  for (const [k, v] of Object.entries(o.fakeEnv ?? {})) args.push('--fake-env', `${k}=${v}`);
  runScript('runner-ctl.sh', args, 60_000);
}

export function stopFleetRunner(a: FleetAgent) {
  try { runScript('runner-ctl.sh', ['stop', '--agent-id', a.agentId], 90_000); } catch { /* best-effort cleanup; asserted elsewhere */ }
}

export type RunnerStatus = { runner: 'up' | 'down'; pid: number | null; provider_pids?: number[] };
export function runnerStatus(a: FleetAgent): RunnerStatus {
  const out = runScript('runner-ctl.sh', ['status', '--agent-id', a.agentId]).trim().split('\n');
  return JSON.parse(out[out.length - 1]) as RunnerStatus;
}

export const partition = (a: FleetAgent) => runScript('runner-ctl.sh', ['partition', '--agent-id', a.agentId]);
export const heal = (a: FleetAgent) => runScript('runner-ctl.sh', ['heal', '--agent-id', a.agentId]);

/** True if a process with this pid exists and is not a zombie. */
export function pidAlive(pid: number): boolean {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch { return false; }
}

export type TraceRec = { pid: number; pgid: number; argv: string[]; env_keys: string[]; children: number[] };
export function readTrace(file: string): TraceRec[] {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as TraceRec) : [];
}

/** Every pid in /proc whose process group is `pgid` (descendants that stayed in the provider's group). */
export function pgMembers(pgid: number): number[] {
  const out: number[] = [];
  for (const d of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${d}/stat`, 'utf8');
      const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (Number(f[2]) === pgid && f[0] !== 'Z') out.push(Number(d));
    } catch { /* raced with exit */ }
  }
  return out;
}

// ---------------------------------------------------------------- injected clock (ADR-0011 §2)
export function clockAdvance(seconds: number): number {
  return Number(engineAdmin('clock', 'advance', '--seconds', String(seconds)).offset_s);
}
/** Advance in steps ≤ 20 s with a pause > heartbeat interval (5 s in the isolated stack) between steps, so live
 * agents stay fresh (30 s window) and only the timer under test can fire (ADR-0011 §2). */
export async function advanceClock(totalS: number, stepS = 20): Promise<number> {
  let off = 0;
  for (let left = totalS; left > 0; left -= stepS) {
    off = clockAdvance(Math.min(stepS, left));
    if (left > stepS) await new Promise((r) => setTimeout(r, 6_000));
  }
  return off;
}
export function clockReset() {
  engineAdmin('clock', 'reset');
}

// ---------------------------------------------------------------- engine control (ADR-0011 §9)
export function engineCtlS2(action: 'kill' | 'start' | 'db-restart' | 'planka-pause' | 'planka-unpause') {
  runScript('engine-ctl.sh', [action], 240_000);
}

// ---------------------------------------------------------------- fleet admin
export function grantFleetAdmin() {
  engineAdmin('grant', '--username', s1Env().CC_OPERATOR_USERNAME, '--role', 'fleet_admin');
}

export type AgentRow = { id: string; unix_user: string; state: string; current_attempt_id: string | null; heartbeat_at: string | null };
export async function agents(op: EngineApi): Promise<AgentRow[]> {
  return (await op.ok<{ items: AgentRow[] }>('/agents')).items;
}
export async function agentById(op: EngineApi, id: string): Promise<AgentRow> {
  const a = (await agents(op)).find((x) => x.id === id);
  expect(a, `agent ${id} listed by GET /agents`).toBeTruthy();
  return a!;
}
export async function agentCommand(op: EngineApi, id: string, cmd: 'drain' | 'enable' | 'disable' | 'quarantine', reason?: string) {
  return op.post(`/agents/${id}/commands`, { command: cmd, ...(reason ? { reason } : {}) });
}
export type AttentionRow = { id: string; dedup_key: string; severity: string; state: string; links?: Record<string, unknown> };
export async function attentions(op: EngineApi): Promise<AttentionRow[]> {
  return (await op.ok<{ items: AttentionRow[] }>('/attentions')).items;
}

// ---------------------------------------------------------------- DB invariants (read-only)
export function activeAttemptsByTask(taskIds: string[]): Map<string, number> {
  const rows = dbq<{ task_id: string; n: number }>(
    "select task_id::text, count(*)::int n from engine.attempts where task_id = any($1::uuid[]) and state in ('leased','running') group by task_id",
    [taskIds]);
  return new Map(rows.map((r) => [r.task_id, Number(r.n)]));
}
export function activeLeasesByAgent(agentIds: string[]): Map<string, number> {
  const rows = dbq<{ agent_id: string; n: number }>(
    'select agent_id::text, count(*)::int n from engine.leases where agent_id = any($1::uuid[]) and released_at is null group by agent_id',
    [agentIds]);
  return new Map(rows.map((r) => [r.agent_id, Number(r.n)]));
}
export function attemptsOf(taskId: string) {
  return dbq<{ id: string; seq: number; state: string; agent_id: string; lease_epoch: number; failure_class: string | null }>(
    'select id::text, seq, state, agent_id::text, lease_epoch, failure_class from engine.attempts where task_id = $1 order by seq', [taskId]);
}
