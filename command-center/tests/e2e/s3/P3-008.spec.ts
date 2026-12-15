// P3-008 跨專案 ACL/RBAC (FR-P3-008, owner W1, profile fake, mode ui). TDD RED until S3 lands (ADR-0012 §1, §7, §8).
// Given owner/dev/viewer 及另一 project
// When 嘗試讀/寫他人 task、run、artifact、SSE
// Then API/畫面/計數皆隔離；撤權後連線及下載失效
import { request as pwRequest } from '@playwright/test';
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, guardPage, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import { command, heldTask } from '../support/s2';
import { createSpec, dashboard, grant, PNG_1PX, revoke, setDeps, sseCollect, upload } from '../support/s3';

test('P3-008 | 跨專案 ACL/RBAC', {
  annotation: [{ type: 'case_id', description: 'P3-008' }, { type: 'requirement_id', description: 'FR-P3-008' }],
}, async ({ page, request, browser, consoleGuard }, info) => {
  test.setTimeout(240_000);
  const label = `P3-008-${Date.now()}`;
  const mine = await seedBoard(request, `${label}-mine`);      // operator granted by seedBoard
  const other = await seedBoard(request, `${label}-other`);
  grant('owner', mine.projectId);
  grant('owner', other.projectId);
  grant('viewer', mine.projectId);
  const op = await engineLogin(request, 'operator');
  const ownerCtx = await pwRequest.newContext();
  const owner = await engineLogin(ownerCtx, 'owner');
  const viewerCtx = await pwRequest.newContext();
  const viewer = await engineLogin(viewerCtx, 'viewer');

  const myTask = await heldTask(op, mine.projectId, `${label} 我的`);
  // SPEC §3.1 four-eyes: the owner cannot approve a task they wrote, so the other project's task is written while the
  // operator still has access and approved by the owner; then the project becomes the owner's only (setup change, internal review S2)
  const otherTask = await heldTask(op, other.projectId, `${label} 別人的`);
  revoke('operator', other.projectId);                           // the "other" project belongs to the owner only
  const myAtt = await upload(request, mine.projectId, 'mine.png', 'image/png', PNG_1PX);
  const otherAtt = await upload(ownerCtx, other.projectId, 'other.png', 'image/png', PNG_1PX);
  expect([myAtt.status, otherAtt.status]).toEqual([201, 201]);

  // Developer: the other project does not exist for them (404, not 403), for every object type.
  for (const p of [`/tasks/${otherTask.id}`, `/tasks/${otherTask.id}/attempts`, `/tasks/${otherTask.id}/test-runs`,
    `/projects/${other.projectId}/graph`, `/projects/${other.projectId}/tasks`, `/attachments/${otherAtt.body.id}/content`]) {
    expect((await op.get(p)).status, `operator GET ${p}`).toBe(404);
  }
  // Sent directly with the task's real version (read by the owner), so a refusal can only come from access control.
  const otherVersion = (await owner.task(otherTask.id)).version;
  expect((await op.post(`/tasks/${otherTask.id}/commands`, { command: 'ready', expected_version: otherVersion })).status,
    'operator command on foreign task').toBe(404);
  expect((await op.post(`/projects/${other.projectId}/specs`, { title: 'x' })).status).toBe(404);
  expect((await setDeps(op, myTask.id, [otherTask.id])).status, 'cannot even name a foreign task as prerequisite').toBe(404);
  const opDash = await dashboard(op);
  expect(opDash.projects.map((p) => p.id)).toContain(mine.projectId);
  expect(opDash.projects.map((p) => p.id), 'counts exclude the foreign project').not.toContain(other.projectId);

  // Viewer: reads its project, writes nothing (403 on visible objects), UI offers no write controls.
  expect((await viewer.get(`/tasks/${myTask.id}`)).status).toBe(200);
  expect((await command(viewer, myTask.id, 'cancel')).status, 'viewer cannot command').toBe(403);
  expect((await viewer.post(`/projects/${mine.projectId}/specs`, { title: 'x' })).status, 'viewer cannot create specs').toBe(403);
  expect((await upload(viewerCtx, mine.projectId, 'v.png', 'image/png', PNG_1PX)).status, 'viewer cannot upload').toBe(403);
  expect((await viewer.get(`/tasks/${otherTask.id}`)).status).toBe(404);
  const vPage = await browser.newPage();
  guardPage(vPage, consoleGuard, 'viewer');  // SPEC §9.3: every page (internal review R9)
  await webLogin(vPage, 'viewer');
  await vPage.goto(taskPageUrl(mine.projectId, myTask.id));
  await expect(vPage.getByTestId('task-state')).toBeVisible();
  await expect(vPage.getByTestId('task-cancel'), 'no write controls for a viewer').toHaveCount(0);
  await checkpoint(vPage, info, '01-viewer-read-only');

  // SSE is scoped: the operator's stream never carries the foreign project's events.
  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/`);
  const streamP = sseCollect(page, '', 6_000);
  await new Promise((r) => setTimeout(r, 1_000));
  expect((await command(owner, otherTask.id, 'ready')).status).toBe(200);
  expect((await command(op, myTask.id, 'ready')).status).toBe(200);
  const stream = await streamP;
  const projects = stream.frames.map((f) => JSON.parse(f.data ?? '{}').project_id).filter(Boolean);
  expect(projects, 'own project event delivered').toContain(mine.projectId);
  expect(projects, 'foreign project event never delivered').not.toContain(other.projectId);
  await expect(page.locator(`[data-testid=dashboard-project][data-project-id="${other.projectId}"]`)).toHaveCount(0);
  await checkpoint(page, info, '02-operator-scoped');

  // Revocation: the viewer's open stream is closed and their download stops working.
  await vPage.goto(`${engineUrl()}/`);
  await expect(vPage.getByTestId('sse-state')).toHaveAttribute('data-state', 'live', { timeout: 15_000 });
  const dl = await viewerCtx.get(`${engineUrl()}/api/v1/attachments/${myAtt.body.id}/content`);
  expect(dl.status(), 'viewer can download before revocation').toBe(200);
  const live = sseCollect(vPage, '', 8_000);
  await new Promise((r) => setTimeout(r, 1_000));
  revoke('viewer', mine.projectId);
  const after = await live;
  expect(after.frames.map((f) => f.event), 'server tells the open stream it was revoked').toContain('revoked');
  await expect(vPage.locator(`[data-testid=dashboard-project][data-project-id="${mine.projectId}"]`), 'UI drops the project').toHaveCount(0, { timeout: 20_000 });
  expect((await viewer.get(`/tasks/${myTask.id}`)).status, 'read access gone').toBe(404);
  expect((await viewerCtx.get(`${engineUrl()}/api/v1/attachments/${myAtt.body.id}/content`)).status(), 'download gone').toBe(404);
  const reopened = await sseCollect(vPage, '', 3_000);
  expect(reopened.frames.filter((f) => (f.data ?? '').includes(mine.projectId)), 'no events after revocation').toEqual([]);
  await checkpoint(vPage, info, '03-revoked');

  // Outsider (no grants at all): empty overview, everything 404.
  const outsider = await engineLogin(await pwRequest.newContext(), 'outsider');
  expect((await dashboard(outsider)).projects.filter((p) => [mine.projectId, other.projectId].includes(p.id))).toEqual([]);
  expect((await outsider.get(`/tasks/${myTask.id}`)).status).toBe(404);
  await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
    case_id: 'P3-008', mine: mine.projectId, other: other.projectId, sse_projects: projects }, null, 2) });
  await vPage.close();
  await ownerCtx.dispose();
  await viewerCtx.dispose();
});
