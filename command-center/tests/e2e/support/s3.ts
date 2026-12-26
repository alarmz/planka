// S3 test kit (ADR-0012): roles, Spec Studio, attachments, DAG, fake-profile DONE pipeline, events, dashboard.
// Same seams discipline as s1.ts/s2.ts: public API, Command Center web, control scripts, read-only DB, real processes.
import fs from 'node:fs';
import path from 'node:path';
import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { brief, dbq, EngineApi, engineAdmin, engineUrl, pollUntil, ROOT, runScript, s1Env, Task } from './s1';
import { registerFleetAgent, startFleetRunner, stopFleetRunner, type FleetAgent } from './s2';

export type ProjectRole = 'owner' | 'operator' | 'viewer';
export const userOf = (role: 'owner' | 'operator' | 'viewer' | 'outsider') => s1Env()[`CC_${role.toUpperCase()}_USERNAME`];

export function grant(role: ProjectRole, projectId: string, who: 'owner' | 'operator' | 'viewer' | 'outsider' = role) {
  engineAdmin('grant', '--username', userOf(who), '--project-id', projectId, '--role', role);
}
export function revoke(who: 'owner' | 'operator' | 'viewer' | 'outsider', projectId: string) {
  engineAdmin('revoke', '--username', userOf(who), '--project-id', projectId);
}

/** The `outsider` identity has no project on this stack (P3 and G7 cases start from that). A test that makes it the owner of
 *  something (an import it starts, a project it proposes) calls this afterwards. */
export function dropOutsiderGrants() {
  const rows = dbq<{ project_id: string }>(
    'select g.project_id::text as project_id from engine.project_grants g join engine.users u on u.id = g.user_id where u.username = $1',
    [userOf('outsider')]);
  for (const r of rows) revoke('outsider', r.project_id);
}

// ---------------------------------------------------------------- Spec Studio (ADR-0012 §2, §3)
export type Spec = { id: string; project_id: string; title: string };
export type Revision = { id: string; spec_id: string; revision: number; content_digest: string; status: string; version: number;
  approval_id: string | null; proposal: unknown; attachment_ids: string[] };
export type Proposal = { tasks: { key: string; title: string; capability: string; priority: number; requirement_ids: string[]; depends_on: string[] }[] };

export const proposalFixture = (name: string): Proposal =>
  JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/spec_proposals', `${name}.json`), 'utf8')) as Proposal;
export const conversationFixture = () =>
  JSON.parse(fs.readFileSync(path.join(ROOT, 'tests/fixtures/spec_conversation/default.json'), 'utf8')) as
    { turns: { body_markdown: string; proposal?: Proposal }[] };

export async function createSpec(api: EngineApi, projectId: string, title: string): Promise<Spec> {
  const r = await api.post<Spec>(`/projects/${projectId}/specs`, { title });
  expect(r.status, `create spec HTTP ${r.status} ${brief(r.body)}`).toBe(201);
  return r.body;
}

export async function saveRevision(api: EngineApi, specId: string, body: { content_markdown: string; attachment_ids?: string[]; proposal?: Proposal }) {
  const r = await api.post<Revision>(`/specs/${specId}/revisions`, body);
  expect(r.status, `save revision HTTP ${r.status} ${brief(r.body)}`).toBe(201);
  return r.body;
}

export async function revision(api: EngineApi, id: string) { return api.ok<Revision>(`/spec-revisions/${id}`); }

/** Owner approval bound to the revision's current digest (ADR-0012 §2). Returns the raw response for refusal tests. */
export async function approveRevision(owner: EngineApi, revId: string, override: { digest?: string; expected_version?: number } = {}) {
  const rev = await revision(owner, revId);
  return owner.post(`/spec-revisions/${revId}/approve`, { decision: 'approve', digest: override.digest ?? rev.content_digest,
    expected_version: override.expected_version ?? rev.version, reason: 'S3 test approval' });
}

export async function materialize(api: EngineApi, revId: string, key?: string) {
  const rev = await revision(api, revId);
  const digest = String((rev as unknown as { proposal_digest?: string }).proposal_digest ?? '');
  return api.call<{ items: Task[]; replayed?: boolean }>('POST', `/spec-revisions/${revId}/materialize`,
    { data: { proposal_digest: digest, expected_version: rev.version }, headers: { 'Idempotency-Key': key ?? `t-${crypto.randomUUID()}` } });
}

/** draft → approved → materialized: returns the tasks keyed by proposal key (HOLD, bound to the revision). */
export async function approvedDag(op: EngineApi, owner: EngineApi, projectId: string, title: string, proposal: Proposal) {
  const spec = await createSpec(op, projectId, title);
  const rev = await saveRevision(op, spec.id, { content_markdown: `# ${title}\n\n合成規格內容。`, proposal });
  const ap = await approveRevision(owner, rev.id);
  expect(ap.status, `approve HTTP ${ap.status} ${brief(ap.body)}`).toBe(200);
  const m = await materialize(op, rev.id);
  expect(m.status, `materialize HTTP ${m.status} ${brief(m.body)}`).toBe(200);
  const byKey: Record<string, Task> = {};
  for (const t of m.body.items) byKey[String(t.proposal_key)] = t;
  return { spec, rev, tasks: byKey };
}

// ---------------------------------------------------------------- attachments (ADR-0012 §8)
export async function upload(ctx: APIRequestContext, projectId: string, filename: string, contentType: string, data: Buffer) {
  const res = await ctx.fetch(`${engineUrl()}/api/v1/projects/${projectId}/attachments`, {
    method: 'POST', data, failOnStatusCode: false,
    headers: { 'Content-Type': contentType, 'X-Filename': encodeURIComponent(filename), 'Idempotency-Key': `t-${crypto.randomUUID()}` } });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* kept as text */ }
  return { status: res.status(), body };
}

/** 1x1 PNG (synthetic). */
export const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

// ---------------------------------------------------------------- dependencies / graph (ADR-0012 §4)
export async function setDeps(api: EngineApi, taskId: string, prerequisiteIds: string[]) {
  const cur = await api.task(taskId);
  return api.call('PUT', `/tasks/${taskId}/dependencies`, { data: { prerequisite_ids: prerequisiteIds, expected_version: cur.version },
    headers: { 'Idempotency-Key': `t-${crypto.randomUUID()}` } });
}
export type Graph = { nodes: Task[]; edges: { task_id: string; prerequisite_id: string }[]; critical_path: string[] };
export const graph = (api: EngineApi, projectId: string) => api.ok<Graph>(`/projects/${projectId}/graph`);

// ---------------------------------------------------------------- DONE pipeline with a real merge (ADR-0012 §5, ADR-0013 §1)
/** Bind the project to its local bare repo (the Engine is the broker and only writer; SPEC §7). */
export const repoBind = (projectId: string) => engineAdmin('repo-bind', '--project-id', projectId);
/** Read-only git inside the Engine container, independent of the Engine API (scripts/git-inspect.sh). */
export const gitInspect = (projectId: string, ...args: string[]) => runScript('git-inspect.sh', [projectId, ...args], 60_000).trim();
export const mainSha = (projectId: string) => gitInspect(projectId, 'rev-parse', 'refs/heads/main');

export type Pipeline = { dev: FleetAgent; reviewer: FleetAgent; validator: FleetAgent };
export function startPipeline(dir: string, projectIds: string[]): Pipeline {
  const p = {
    dev: registerFleetAgent(dir, 'claude-ai01', projectIds, ['dev']),
    reviewer: registerFleetAgent(dir, 'codex-ai01', projectIds, ['review']),
    validator: registerFleetAgent(dir, 'claude-ai02', projectIds, ['validation']),
  };
  startFleetRunner(p.dev, 'success');
  startFleetRunner(p.reviewer, 'review_accept');
  startFleetRunner(p.validator, 'validate_pass');
  return p;
}
export function stopPipeline(p: Pipeline | undefined) {
  if (!p) return;
  for (const a of [p.dev, p.reviewer, p.validator]) stopFleetRunner(a);
}

export type MergeResult = { repo: string; merged: boolean; target_before: string; merged_sha: string; tree: string;
  smoke: { status: string; checks: { name: string; ok: boolean }[] } };

/** Wait for MERGE_PENDING, the owner approves the merge bound to that exact candidate, and DONE must be a REAL merge:
 *  main (read from the repo itself) is the validated candidate, its tree is the validated tree, post-merge smoke passed. */
export async function approveMerge(owner: EngineApi, taskId: string, timeoutMs = 120_000) {
  const t = await pollUntil(() => owner.task(taskId), (x) => x.state === 'MERGE_PENDING' || x.state === 'NEEDS_ATTENTION',
    { timeoutMs, message: `task ${taskId} reached MERGE_PENDING through review + validation` });
  expect(t.state, `task ${taskId} state before merge`).toBe('MERGE_PENDING');
  const cand = t as unknown as { candidate_sha: string; target_sha: string; candidate_tree: string; project_id: string };
  expect(cand.candidate_sha, 'MERGE_PENDING carries the validated candidate').toMatch(/^[0-9a-f]{40}$/);
  expect(mainSha(cand.project_id), 'nothing merged before the owner approves').toBe(cand.target_sha);
  const apprId = String(t.merge_approval_id ?? '');
  expect(apprId, 'merge approval exists').toMatch(/^[0-9a-f-]{36}$/);
  const appr = await owner.ok<{ digest: string; version: number }>(`/approvals/${apprId}`);
  const r = await owner.post(`/approvals/${apprId}/decision`, { decision: 'approve', digest: appr.digest, expected_version: appr.version });
  expect(r.status, `merge approval HTTP ${r.status} ${brief(r.body)}`).toBe(200);
  const done = await pollUntil(() => owner.task(taskId), (x) => x.state === 'DONE', { timeoutMs: 30_000, message: `task ${taskId} DONE` });
  expectRealMerge(cand.project_id, done.merge_result as MergeResult, cand);
  return done;
}

export function expectRealMerge(projectId: string, m: MergeResult, cand: { candidate_sha: string; target_sha: string; candidate_tree: string }) {
  expect(m.repo, 'merged into the bound repository').toBe('local');
  expect(m.merged, 'merge_result says merged').toBe(true);
  expect(m.merged_sha, 'merged commit is the validated candidate').toBe(cand.candidate_sha);
  expect(m.target_before, 'merged onto the validated target').toBe(cand.target_sha);
  expect(m.smoke.status, `post-merge smoke ${JSON.stringify(m.smoke)}`).toBe('pass');
  const main = mainSha(projectId);
  expect(main, 'repo main (read from git, not the API) is the merged candidate').toBe(cand.candidate_sha);
  expect(gitInspect(projectId, 'rev-parse', 'refs/heads/main^{tree}'), 'main tree == validated tree').toBe(cand.candidate_tree);
  expect(gitInspect(projectId, 'rev-list', '--first-parent', 'refs/heads/main').split('\n'), 'history kept: target still in main')
    .toContain(cand.target_sha);
}

// ---------------------------------------------------------------- events / dashboard (ADR-0012 §6, §7)
export const eventsHorizonAdvance = () => engineAdmin('events-horizon', '--advance');
export type DashProject = { id: string; name: string; counts: Record<string, number>; progress: number | null; progress_numerator: number;
  progress_denominator: number; blocked: number; last_updated: string };
export type Dashboard = { projects: DashProject[]; agents: unknown[]; attention: unknown[]; snapshot_version: number };
export const dashboard = (api: EngineApi, q = '') => api.ok<Dashboard>(`/dashboard${q}`);

/** Read-only DB truth for counts (ADR-0010 §6 read-only role). */
export function dbStateCounts(projectId: string): Record<string, number> {
  const rows = dbq<{ state: string; n: number }>('select state, count(*)::int n from engine.tasks where project_id = $1 group by state', [projectId]);
  return Object.fromEntries(rows.map((r) => [r.state, r.n]));
}

/** Read the SSE stream inside the page (browser session cookie) for `ms`, then abort; returns status, parsed frames. */
export async function sseCollect(page: Page, query = '', ms = 3_000, headers: Record<string, string> = {}) {
  return page.evaluate(async ({ query, ms, headers }) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ms);
    let status = 0; let text = '';
    try {
      const res = await fetch(`/api/v1/events${query}`, { signal: ctl.signal, headers, credentials: 'same-origin' });
      status = res.status;
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      for (;;) { const { value, done } = await reader.read(); if (done) break; text += dec.decode(value, { stream: true }); }
    } catch { /* aborted after ms: expected for a live stream */ } finally { clearTimeout(timer); }
    const frames = text.split('\n\n').filter((f) => f.trim() && !f.startsWith(':')).map((f) => {
      const o: Record<string, string> = {};
      for (const ln of f.split('\n')) { const k = ln.indexOf(':'); if (k > 0) o[ln.slice(0, k)] = (o[ln.slice(0, k)] ?? '') + ln.slice(k + 1).trimStart(); }
      return o;
    });
    return { status, frames, text };
  }, { query, ms, headers });
}
