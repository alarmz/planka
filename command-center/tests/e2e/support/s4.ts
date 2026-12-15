// S4 sandbox GitLab helpers (ADR-0018). Reads GitLab with curl (TLS verified against the test CA; the token is passed in a
// 0600 header file, never on a command line). Never prints secrets.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect, type Page } from '@playwright/test';
import { ROOT, brief, engineAdmin, pollUntil, runScript, s1Env, type EngineApi } from './s1';
import { registerFleetAgent, startFleetRunner, stopFleetRunner, type FleetAgent } from './s2';

export function glEnv(): Record<string, string> {
  const f = path.join(process.env.CC_STATE_DIR ?? path.join(ROOT, '.state'), 'gitlab.env');
  if (!fs.existsSync(f)) throw new Error(`INFRA: ${f} missing: sandbox GitLab not provisioned (scripts/gitlab-up.sh)`);
  return Object.fromEntries(fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.includes('=') && !l.startsWith('#'))
    .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}

function headerFile(token: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gl-'));
  const f = path.join(d, 'h');
  fs.writeFileSync(f, `PRIVATE-TOKEN: ${token}\n`, { mode: 0o600 });
  return f;
}

/** GitLab REST read as the broker (what the broker can see); `asRoot` only for the sandbox's own admin facts. */
export function gl<T = any>(method: 'GET' | 'PUT', p: string, opts: { asRoot?: boolean; form?: Record<string, string> } = {}): T {
  const e = glEnv();
  const hf = headerFile(opts.asRoot ? e.CC_GITLAB_ROOT_TOKEN : e.CC_GITLAB_BROKER_TOKEN);
  try {
    const args = ['-fsS', '--cacert', e.CC_GITLAB_CA_FILE, '-X', method, '-H', `@${hf}`];
    for (const [k, v] of Object.entries(opts.form ?? {})) args.push('--data-urlencode', `${k}=${v}`);
    const out = execFileSync('curl', [...args, `https://127.0.0.1:${e.CC_GITLAB_PORT}/api/v4${p}`], { encoding: 'utf8', timeout: 30_000 });
    return (out ? JSON.parse(out) : null) as T;
  } finally {
    fs.rmSync(path.dirname(hf), { recursive: true, force: true });
  }
}
export const glProject = () => glEnv().CC_GITLAB_PROJECT_ID;
export const branchSha = (name: string): string | null => {
  try { return gl<{ commit: { id: string } }>('GET', `/projects/${glProject()}/repository/branches/${encodeURIComponent(name)}`).commit.id; } catch { return null; }
};
export const mrsFor = (branch: string) => gl<{ iid: number; description: string; state: string }[]>('GET',
  `/projects/${glProject()}/merge_requests?state=all&source_branch=${encodeURIComponent(branch)}`);
export const mrNotes = (iid: number) => gl<{ body: string }[]>('GET', `/projects/${glProject()}/merge_requests/${iid}/notes?sort=asc&per_page=100`)
  .filter((n) => n.body.includes('Command Center review'));
export const glCommit = (sha: string) => gl<{ id: string; parent_ids: string[] }>('GET', `/projects/${glProject()}/repository/commits/${sha}`);

export type GitView = { binding: string | null; candidate_sha: string | null; target_sha: string | null; candidate_ref: string | null;
  mr_iid: number | null; mr_url: string | null; ci: { pipeline_id: number; status: string; source: string; candidate_sha: string } | null;
  ops: { op_key: string; kind: string; state: string; result: any }[]; merge_result: any };
export const gitOf = (api: EngineApi, taskId: string) => api.ok<GitView>(`/tasks/${taskId}/git`);

/** The sandbox is shared: a case that broke main (G4-010 before its revert) must not poison the next one. If main lacks a path
 *  the post-merge smoke requires, re-sync the seed (scripts/gitlab-up.sh: a new commit on main, never a force push). */
export function sandboxMainHealthy() {
  const files = (p: string) => gl<{ path: string }[]>('GET', `/projects/${glProject()}/repository/tree?ref=main&recursive=true&per_page=100`)
    .map((x) => x.path).includes(p);
  const required = ['README.md', 'ci/run-tests.sh', 'docs/RELEASE.md'];
  if (required.every(files)) return;
  runScript('gitlab-up.sh', [], 900_000);
  expect(required.filter((p) => !files(p)), 'sandbox main restored from the seed').toEqual([]);
}

/** A Command Center project bound to the sandbox GitLab project (the Engine mirrors it; ADR-0018 §4). */
export function bindGitlab(projectId: string) {
  sandboxMainHealthy();
  engineAdmin('repo-bind', '--project-id', projectId, '--kind', 'gitlab');
  engineAdmin('grant', '--username', s1Env().CC_OWNER_USERNAME, '--project-id', projectId, '--role', 'owner');
}

export type Crew = { dev: FleetAgent; reviewer: FleetAgent; validator: FleetAgent };
/** Claude dev, Codex review (cross-provider), Claude validation (a third identity). */
export function startCrew(dir: string, projectId: string, scenarios: { dev?: string; review?: string; validate?: string } = {}): Crew {
  const c = {
    dev: registerFleetAgent(dir, 'claude-ai01', [projectId], ['dev']),
    reviewer: registerFleetAgent(dir, 'codex-ai01', [projectId], ['review']),
    validator: registerFleetAgent(dir, 'claude-ai02', [projectId], ['validation']),
  };
  startFleetRunner(c.dev, scenarios.dev ?? 'success');
  startFleetRunner(c.reviewer, scenarios.review ?? 'review_accept');
  startFleetRunner(c.validator, scenarios.validate ?? 'validate_pass');
  return c;
}
export function stopCrew(c: Crew | undefined) {
  if (!c) return;
  for (const a of [c.dev, c.reviewer, c.validator]) stopFleetRunner(a);
}

export async function ciFinal(api: EngineApi, taskId: string, candidate?: string, timeoutMs = 420_000) {
  return pollUntil(() => gitOf(api, taskId), (g) => !!g.ci && ['success', 'failed', 'canceled', 'skipped'].includes(g.ci.status)
    && (!candidate || g.ci.candidate_sha === candidate), { timeoutMs, message: `task ${taskId}: candidate pipeline finished` });
}

export async function approveViaApi(owner: EngineApi, approvalId: string) {
  const a = await owner.ok<{ digest: string; version: number }>(`/approvals/${approvalId}`);
  return owner.post(`/approvals/${approvalId}/decision`, { decision: 'approve', digest: a.digest, expected_version: a.version });
}

/** The task page's GitLab panel shows what the broker did (MR, candidate branch, CI of the exact candidate). */
export async function expectGitPanel(page: Page, g: GitView) {
  const panel = page.getByTestId('git-panel');
  await expect(panel, 'GitLab panel on the task page').toBeVisible({ timeout: 15_000 });
  if (g.mr_iid) await expect(panel.getByTestId('git-mr')).toHaveAttribute('data-iid', String(g.mr_iid), { timeout: 15_000 });
  if (g.candidate_ref) await expect(panel.getByTestId('git-candidate-ref')).toHaveText(g.candidate_ref, { timeout: 15_000 });
  if (g.ci) await expect(panel.getByTestId('git-ci')).toHaveAttribute('data-status', g.ci.status, { timeout: 15_000 });
}

export const noSecretIn = (label: string, haystack: string) => {
  const e = glEnv();
  for (const k of ['CC_GITLAB_BROKER_TOKEN', 'CC_GITLAB_ROOT_TOKEN', 'CC_GITLAB_WEBHOOK_TOKEN']) {
    expect(haystack.includes(e[k]), `${label} must not contain ${k}`).toBe(false);
  }
};
export { brief };
