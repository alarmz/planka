// PM8-002 指令選單：輸入專案名稱，出現專案與它的子頁（與專案頁籤列相同）；選「規格」到該專案的規格頁 (PM-8 R2; ADR-0028 §9;
// extension case, not in the frozen catalog: dev regression).
// Given operator 有權限的專案
// When operator 按 Ctrl+K 輸入專案名稱
// Then 「專案」區出現該專案，底下依序是 依賴圖｜規格｜里程碑｜Agent 指引｜Repository；點「規格」到 /projects/<id>/specs，選單關閉
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';

type Project = { id: string; name: string };
type ProjectPage = { items: Project[]; next_cursor?: string | null };

test('PM8-002 | 指令選單：專案與子頁', {
  annotation: [{ type: 'case_id', description: 'PM8-002' }, { type: 'requirement_id', description: 'PM8-R2' }],
}, async ({ page, request }, info) => {
  test.setTimeout(180_000);
  const label = `PM8-002-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  let name = '';
  let cursor: string | null = '';
  while (cursor !== null && !name) {
    const pg: ProjectPage = await op.ok<ProjectPage>(`/projects${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`);
    name = pg.items.find((p) => p.id === seeded.projectId)?.name ?? '';
    cursor = pg.next_cursor ?? null;
  }
  expect(name, 'precondition: the operator sees the project').toBeTruthy();

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/tasks`);
  await page.keyboard.press('Control+k');
  await page.getByTestId('palette-input').fill(name);
  const section = page.locator('[data-testid="palette-section"][data-section="projects"]');
  const ofProject = section.locator(`[data-testid="palette-item"][data-project-id="${seeded.projectId}"]`);
  await expect(ofProject.first()).toHaveAttribute('data-kind', 'project');
  await expect(ofProject.locator('.palette-label')).toHaveText([name, '依賴圖', '規格', '里程碑', 'Agent 指引', 'Repository']);
  await checkpoint(page, info, '01-project-and-tabs');

  await ofProject.filter({ has: page.locator('.palette-label', { hasText: /^規格$/ }) }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${seeded.projectId}/specs$`));
  await expect(page.getByTestId('palette')).toBeHidden();
  await expect(page.getByTestId('project-tab-specs')).toHaveAttribute('aria-current', 'page');
});
