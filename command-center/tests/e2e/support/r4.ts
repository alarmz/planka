// ADR-0019 Repo 設定 helpers: the second sandbox GitLab project (cc-sandbox/app2) and per-project GitLab reads.
// Extension cases (R4-*) are not in the frozen catalog: dev regression, never acceptance evidence.
import { expect } from '@playwright/test';
import { brief, engineAdmin, s1Env, type EngineApi } from './s1';
import { gl, glEnv, sandboxMainHealthy } from './s4';

export const glProject2 = (): string => {
  const p = glEnv().CC_GITLAB_PROJECT2_ID;
  if (!p) throw new Error('INFRA: CC_GITLAB_PROJECT2_ID missing: re-run scripts/gitlab-up.sh (ADR-0019 second sandbox project)');
  return p;
};
export const branchShaIn = (project: string, name: string): string | null => {
  try { return gl<{ commit: { id: string } }>('GET', `/projects/${project}/repository/branches/${encodeURIComponent(name)}`).commit.id; } catch { return null; }
};
export const mrsIn = (project: string, branch: string) => gl<{ iid: number; description: string; state: string }[]>('GET',
  `/projects/${project}/merge_requests?state=all&source_branch=${encodeURIComponent(branch)}`);

export function makeRepoAdmin(): void {
  engineAdmin('grant', '--username', s1Env().CC_VIEWER_USERNAME, '--role', 'repo_admin');
}

export type RepoTarget = { id: string; gitlab_project_id: number; project_path: string; check_ok: boolean };
export type RepoConnection = { id: string; name: string; secrets: Record<string, string>; targets: RepoTarget[] };

/** The sandbox connection's target for cc-sandbox/app2, created if missing and checked green (repo_admin = the viewer user). */
export async function app2Target(admin: EngineApi): Promise<RepoTarget> {
  sandboxMainHealthy();
  const settings = async () => (await admin.ok<{ connections: RepoConnection[] }>('/repo-settings')).connections;
  const sb = (await settings()).find((c) => c.name === 'sandbox');
  expect(sb, 'sandbox connection bootstrapped from the sandbox env').toBeTruthy();
  let t = sb!.targets.find((x) => String(x.gitlab_project_id) === glProject2());
  if (!t) {
    const r = await admin.post(`/repo-connections/${sb!.id}/targets`, { gitlab_project_id: Number(glProject2()), project_path: 'cc-sandbox/app2' });
    expect(r.status, `create app2 target: ${brief(r.body)}`).toBe(201);
    t = r.body as RepoTarget;
  }
  const chk = await admin.post(`/repo-targets/${t.id}/check`, {});
  expect(chk.status).toBe(200);
  expect(chk.body.ok, `app2 target check: ${brief(chk.body)}`).toBe(true);
  return { ...t, check_ok: true };
}
