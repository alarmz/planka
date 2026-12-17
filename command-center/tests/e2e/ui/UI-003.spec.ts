// UI-003 總覽的 Agent 表分頁 (user request 2026-12-17 「總覽的 Agent 表加上分頁」; extension case, not in the frozen catalog:
// dev regression).
// Given 一個專案，operator 看得到超過一頁（20 個）的 agent
// When operator 打開總覽
// Then Agent 表一次只列 20 個，顯示「第 1 / N 頁，共 M 個」；第一頁不能按上一頁；按下一頁換成另一批 agent，回上一頁回到原本那批
import { test, expect } from '../support/fixtures';
import { engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { registerFleetAgent, tmpDir } from '../support/s2';
import { grant } from '../support/s3';
import type { Page } from '@playwright/test';

const PAGE_SIZE = 20;
const ids = (page: Page) => page.getByTestId('overview-agent').evaluateAll((rows) => rows.map((r) => r.getAttribute('data-agent-id')));

test('UI-003 | 總覽 Agent 表分頁', {
  annotation: [{ type: 'case_id', description: 'UI-003' }, { type: 'requirement_id', description: 'USER-GUIDE' }],
}, async ({ page, request }) => {
  test.setTimeout(300_000);
  const seeded = await seedBoard(request, `UI-003-${Date.now()}`);
  grant('operator', seeded.projectId);
  const dir = tmpDir('ui-003');
  for (let i = 0; i < PAGE_SIZE + 3; i++) registerFleetAgent(dir, 'claude-ai01', [seeded.projectId], ['dev']);
  const op = await engineLogin(request, 'operator');
  const visible = (await op.ok<{ agents: unknown[] }>('/dashboard')).agents.length;
  expect(visible, 'precondition: more than one page of agents').toBeGreaterThan(PAGE_SIZE);

  await webLogin(page, 'operator');
  await page.goto(`${engineUrl()}/`);
  await expect(page.getByTestId('overview-agent').first()).toBeVisible();
  const pages = Math.ceil(visible / PAGE_SIZE);
  await expect(page.getByTestId('agent-page-info')).toHaveText(`第 1 / ${pages} 頁，共 ${visible} 個`);
  const first = await ids(page);
  expect(first, 'page 1 lists one page of agents').toHaveLength(PAGE_SIZE);
  await expect(page.getByTestId('agent-page-prev')).toBeDisabled();

  await page.getByTestId('agent-page-next').click();
  await expect(page.getByTestId('agent-page-info')).toHaveText(`第 2 / ${pages} 頁，共 ${visible} 個`);
  const second = await ids(page);
  expect(second.length, 'page 2 is not empty').toBeGreaterThan(0);
  expect(second.length).toBeLessThanOrEqual(PAGE_SIZE);
  expect(second.filter((x) => first.includes(x)), 'page 2 shows other agents').toEqual([]);

  await page.getByTestId('agent-page-prev').click();
  await expect(page.getByTestId('agent-page-info')).toHaveText(`第 1 / ${pages} 頁，共 ${visible} 個`);
  expect(await ids(page), 'back to page 1').toEqual(first);
});
