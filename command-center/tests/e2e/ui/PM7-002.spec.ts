// PM7-002 viewer 看得到里程碑與健康度，但沒有任何編輯按鈕；備註只有 owner 能改 (PM7-R11，並涵蓋 PM7-R13 在里程碑頁上的
// 部分；extension case, not in the frozen catalog: dev regression).
// Given 一個專案有一個里程碑；owner、operator、viewer 各有對應的專案權限
// When owner 在「里程碑」頁籤按「編輯備註」寫一句備註並儲存；operator、viewer 各自打開同一頁
// Then owner 存完看得到備註；viewer 看得到健康度（色點＋文字）、備註、里程碑與進度，但沒有新增、編輯、刪除、編輯備註；
//      operator 可以新增與編輯里程碑，但沒有「編輯備註」
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, guardPage, seedBoard, webLogin, brief } from '../support/s1';
import { grant } from '../support/s3';

const NOTE = '等客戶回覆規格，預計下週恢復進度';
const HEALTH_TEXT: Record<string, string> = { on_track: '正常', at_risk: '有風險', off_track: '落後', inactive: '沒有活動' };
const HEALTH_VAR: Record<string, string> = { on_track: '--ok', at_risk: '--warn', off_track: '--bad', inactive: '--muted' };

test('PM7-002 | viewer 唯讀；備註只有 owner 能改', {
  annotation: [{ type: 'case_id', description: 'PM7-002' }, { type: 'requirement_id', description: 'PM7-R11' },
    { type: 'requirement_id', description: 'PM7-R13' }],
}, async ({ page, request, browser, consoleGuard }, info) => {
  const seeded = await seedBoard(request, `PM7-002-${Date.now()}`); // grants operator
  grant('owner', seeded.projectId);
  grant('viewer', seeded.projectId);
  const op = await engineLogin(request, 'operator');
  const created = await op.post(`/projects/${seeded.projectId}/milestones`, { name: 'Beta', target_date: '2031-01-31' });
  expect(created.status, `create milestone: HTTP ${created.status} ${brief(created.body)}`).toBe(201);
  const url = `${engineUrl()}/projects/${seeded.projectId}/milestones`;
  const health = (await op.ok<{ health: string }>(`/projects/${seeded.projectId}/milestones`)).health;

  // owner 寫備註
  await webLogin(page, 'owner');
  await page.goto(url);
  await expect(page.getByTestId('status-note-text')).toContainText('尚未填寫備註');
  await page.getByTestId('status-note-edit').click();
  await expect(page.getByTestId('status-note-input')).toBeFocused();
  await page.getByTestId('status-note-input').fill(NOTE);
  await expect(page.getByTestId('status-note-count')).toHaveText(`${[...NOTE].length} / 500`);
  await page.getByTestId('status-note-save').click();
  await expect(page.getByTestId('status-note-text')).toHaveText(NOTE);
  await expect(page.getByTestId('status-note-edit'), 'focus returns to the button that opened the editor').toBeFocused();
  await expect(page.getByTestId('project-health').getByTestId('health-badge'), 'the note does not change the computed health')
    .toHaveAttribute('data-health', health);
  await checkpoint(page, info, '01-owner-note');

  // viewer：看得到，不能改
  const viewerPage = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
  guardPage(viewerPage, consoleGuard, 'viewer');
  await webLogin(viewerPage, 'viewer');
  await viewerPage.goto(url);
  const badge = viewerPage.getByTestId('project-health').getByTestId('health-badge');
  await expect(badge).toHaveAttribute('data-health', health);
  await expect(badge, 'PM7-R13: health in words').toHaveText(HEALTH_TEXT[health]);
  await expect(badge.locator('.health-dot'), 'PM7-R13: and a coloured dot').toBeVisible();
  const [dot, want] = await badge.locator('.health-dot').evaluate((el, name) => { // FIX-W8#8: the real colour, not only "is visible"
    const probe = document.createElement('span');
    probe.style.color = `var(${name})`;
    document.body.appendChild(probe);
    const colour = getComputedStyle(probe).color;
    probe.remove();
    return [getComputedStyle(el).backgroundColor, colour];
  }, HEALTH_VAR[health]);
  expect(dot, `PM7-R13: the dot is filled with the palette colour for ${health}`).toBe(want);
  await expect(viewerPage.getByTestId('status-note-text')).toHaveText(NOTE);
  const row = viewerPage.getByTestId('milestone-row');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Beta');
  await expect(row.getByTestId('milestone-date')).toContainText('2031-01-31');
  await expect(row.getByTestId('milestone-progress')).toContainText('完成 0／共 0');
  for (const id of ['milestone-edit', 'milestone-delete', 'milestone-add', 'milestone-add-submit', 'status-note-edit']) {
    await expect(viewerPage.getByTestId(id), `viewer: no ${id}`).toHaveCount(0);
  }
  await expect(viewerPage.getByTestId('milestones-page').getByRole('button'), 'viewer: no buttons at all on the page').toHaveCount(0);
  await checkpoint(viewerPage, info, '02-viewer-read-only');
  await viewerPage.close();

  // operator：可以管理里程碑，不能改備註
  const opPage = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
  guardPage(opPage, consoleGuard, 'operator');
  await webLogin(opPage, 'operator');
  await opPage.goto(url);
  await expect(opPage.getByTestId('milestone-row')).toHaveCount(1);
  await expect(opPage.getByTestId('milestone-edit')).toBeVisible();
  await expect(opPage.getByTestId('milestone-delete')).toBeVisible();
  await expect(opPage.getByTestId('milestone-add-submit')).toBeVisible();
  await expect(opPage.getByTestId('status-note-text')).toHaveText(NOTE);
  await expect(opPage.getByTestId('status-note-edit'), 'operator: cannot edit the note').toHaveCount(0);
  await opPage.close();
});
