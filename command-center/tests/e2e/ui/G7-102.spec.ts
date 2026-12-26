// G7-102 請 AI 起草：有權限的人才看得到；送出後顯示進行中，提案清單看得到這次請求 (W3-5, W3-7; ADR-0022 §2.2 B; extension case, not
// in the frozen catalog: dev regression).
// Given 一個專案，operator 有 operator 權限、viewer 只有 viewer 權限
// When viewer 開專案的規格清單；operator 開同一頁按「請 AI 起草」，輸入說明送出
// Then viewer 看不到按鈕；operator 看得到按鈕與「要 owner 核准才會派工」的說明；送出後顯示「AI 正在起草」並有連到提案頁的連結；
//      API 的提案清單有一筆這個專案的請求（planning）；提案頁標示這是既有專案的規格草稿請求
// 測試 stack 沒有規劃 agent 時請求會停在 planning；「完成後導向規格頁」「失敗顯示原因」需要假 provider 的 plan 情境，見 W3 回報。
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { grant } from '../support/s3';

type Proposal = { id: string; status: string; version: number; idea: string; project_id: string | null };

test('G7-102 | 請 AI 起草的按鈕、權限與進行中狀態', {
  annotation: [{ type: 'case_id', description: 'G7-102' }, { type: 'requirement_id', description: 'W3-5 W3-7' }],
}, async ({ page, request }, info) => {
  const seeded = await seedBoard(request, `G7-102-${Date.now()}`);
  grant('viewer', seeded.projectId);
  const url = `${engineUrl()}/projects/${seeded.projectId}/specs`;
  const note = `G7-102 ${Date.now()} 為訂單匯出寫一份規格`;

  await webLogin(page, 'viewer');
  // RW3: the button depends on the role query; "no button" only counts once that query has answered with the viewer role
  const roleAnswer = page.waitForResponse((r) => r.url().includes(`/api/v1/dashboard?project_id=${seeded.projectId}`) && r.status() === 200);
  await page.goto(url);
  await expect(page.getByTestId('project-tab-specs')).toBeVisible();
  const dash = await (await roleAnswer).json() as { projects: { id: string; role: string }[] };
  expect(dash.projects.find((p) => p.id === seeded.projectId)?.role, 'the page was told this is a viewer').toBe('viewer');
  await expect(page.getByTestId('ai-draft-open'), 'a viewer may not ask for a draft').toHaveCount(0);

  await page.context().clearCookies();
  await webLogin(page, 'operator');
  await page.goto(url);
  const open = page.getByTestId('ai-draft-open');
  await expect(open).toHaveText('請 AI 起草');
  await expect(page.getByTestId('ai-draft-note')).toHaveText('AI 起草的規格和人寫的一樣，要 owner 核准後才會建立任務、派工。');
  await open.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('ai-draft-input')).toBeFocused();
  await expect(page.getByTestId('ai-draft-submit')).toBeDisabled();
  await page.getByTestId('ai-draft-input').fill(note);
  await checkpoint(page, info, '01-form');
  await page.getByTestId('ai-draft-submit').click();

  const status = page.getByTestId('ai-draft-status');
  await expect(status).toHaveAttribute('data-state', 'working');
  await expect(status).toContainText('AI 正在起草');
  await expect(page.getByTestId('ai-draft-open'), 'no second request while one is running').toHaveCount(0);
  await checkpoint(page, info, '02-working');

  const op = await engineLogin(request, 'operator');
  const mine = (await op.ok<{ items: Proposal[] }>('/proposals')).items.filter((p) => p.project_id === seeded.projectId);
  expect(mine, 'exactly one draft request for this project').toHaveLength(1);
  expect(mine[0].idea).toBe(note);
  expect(mine[0].status).toBe('planning');

  await page.getByTestId('ai-draft-proposal-link').click();
  await expect(page).toHaveURL(new RegExp(`/proposals/${mine[0].id}$`));
  await expect(page.getByTestId('proposal-page')).toHaveAttribute('data-state', 'planning');
  await expect(page.getByTestId('proposal-page')).toContainText('這是既有專案的規格草稿請求');
  await expect(page.getByTestId('proposal-create'), 'a spec draft never offers 建立專案').toHaveCount(0);

  // 收尾：取消這次請求，不留在規劃佇列
  const r = await op.post<Proposal>(`/proposals/${mine[0].id}/reject`, { expected_version: mine[0].version }, false);
  expect(r.status, `cleanup reject HTTP ${r.status}`).toBe(200);
});
