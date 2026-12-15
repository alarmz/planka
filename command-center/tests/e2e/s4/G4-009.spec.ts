// G4-009 GitLab webhook 遺失/重複 (FR-G4-009, owner W6, profile sandbox, mode ui; ADR-0018 §4).
// Given sandbox MR/pipeline
// When 遺失一次 webhook，重送舊 event
// Then poll/reconcile 找回正確 CI 狀態，不倒退
import { randomUUID } from 'node:crypto';
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, pollUntil, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import { command, heldTask, tmpDir } from '../support/s2';
import { bindGitlab, gitOf, gl, glEnv, glProject, startCrew, stopCrew, type Crew } from '../support/s4';

type Hook = { id: number; url: string; pipeline_events: boolean };
const engineHook = () => gl<Hook[]>('GET', `/projects/${glProject()}/hooks`, { asRoot: true }).find((h) => h.url.includes('/integrations/gitlab/webhook'))!;
const setPipelineEvents = (on: boolean) => {
  const h = engineHook();
  gl('PUT', `/projects/${glProject()}/hooks/${h.id}`, { asRoot: true, form: { url: h.url, pipeline_events: String(on) } });
};

test('G4-009 | GitLab webhook 遺失/重複', {
  annotation: [{ type: 'case_id', description: 'G4-009' }, { type: 'requirement_id', description: 'FR-G4-009' }],
}, async ({ page, request }, info) => {
  test.setTimeout(900_000);
  const seeded = await seedBoard(request, `G4-009-${Date.now()}`);
  bindGitlab(seeded.projectId);
  const op = await engineLogin(request, 'operator');
  let crew: Crew | undefined;
  let tid = '';
  setPipelineEvents(false);   // the webhook for this pipeline is lost: GitLab never delivers it
  try {
    expect(engineHook().pipeline_events, 'webhook delivery switched off in GitLab').toBe(false);
    const t0 = await heldTask(op, seeded.projectId, 'G4-009 webhook 遺失');
    tid = t0.id;
    crew = startCrew(tmpDir('g4-009'), seeded.projectId);
    expect((await command(op, t0.id, 'ready')).status).toBe(200);
    const g = await pollUntil(() => gitOf(op, t0.id), (x) => x.ci?.status === 'success', { timeoutMs: 600_000, message: 'CI success learned without a webhook' });
    expect(g.ci!.source, 'recovered by polling GitLab, not by a webhook').toBe('poll');
    expect(g.ci!.candidate_sha).toBe(g.candidate_sha);
    await webLogin(page, 'operator');
    await page.goto(taskPageUrl(seeded.projectId, t0.id));
    await expect(page.getByTestId('git-ci')).toHaveAttribute('data-status', 'success', { timeout: 15_000 });
    await expect(page.getByTestId('git-ci')).toContainText('輪詢');
    await checkpoint(page, info, '01-lost-webhook-recovered-by-poll');
  } finally {
    setPipelineEvents(true);
    stopCrew(crew);
  }
  // replay old events: a duplicate, a stale "running" for the finished pipeline, an older failed pipeline — nothing regresses
  const g = await gitOf(op, tid);
  const e = glEnv();
  const send = async (body: unknown, uuid: string, token = e.CC_GITLAB_WEBHOOK_TOKEN) => {
    const r = await request.post(`${engineUrl()}/api/v1/integrations/gitlab/webhook`, {
      headers: { 'X-Gitlab-Token': token, 'X-Gitlab-Event-UUID': uuid, 'X-Gitlab-Event': 'Pipeline Hook' }, data: body, failOnStatusCode: false });
    return { status: r.status(), body: await r.json().catch(() => null) };
  };
  const evt = (id: number, status: string) => ({ object_kind: 'pipeline', project: { id: Number(e.CC_GITLAB_PROJECT_ID) },
    object_attributes: { id, ref: g.candidate_ref, sha: g.candidate_sha, status } });
  expect((await send(evt(g.ci!.pipeline_id, 'running'), randomUUID(), 'wrong-token')).status, 'unsigned event refused').toBe(401);
  const id1 = randomUUID();
  const r1 = await send(evt(g.ci!.pipeline_id, 'running'), id1);
  const r2 = await send(evt(g.ci!.pipeline_id, 'running'), id1);
  const r3 = await send(evt(g.ci!.pipeline_id - 1, 'failed'), randomUUID());
  expect([r1.status, r1.body?.accepted, r1.body?.reason], 'old running event for a finished pipeline: stale').toEqual([202, false, 'stale']);
  expect([r2.status, r2.body?.reason], 'same event again: duplicate').toEqual([202, 'duplicate']);
  expect([r3.status, r3.body?.accepted], 'older pipeline: ignored').toEqual([202, false]);
  const after = await gitOf(op, tid);
  expect(after.ci!.status, 'CI state never regressed').toBe('success');
  await page.reload();
  await expect(page.getByTestId('git-ci')).toHaveAttribute('data-status', 'success');
  await checkpoint(page, info, '02-replayed-events-no-regression');
  await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
    case_id: 'G4-009', pipeline: g.ci, replay: { stale: r1.body, duplicate: r2.body, older: r3.body } }, null, 2) });
});
