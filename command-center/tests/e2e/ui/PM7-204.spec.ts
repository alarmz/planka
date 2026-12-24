// Given 任務有未回答的提問
// When 直接貼上含 #questions 的網址，面板非同步掛載後再手動捲回頂端
// Then 定位至提問面板，下一輪輪詢不會搶回捲動位置
import { test, expect } from '../support/fixtures';
import { engineLogin, engineUrl, pollUntil, seedBoard, webLogin } from '../support/s1';
import { readyTask, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir } from '../support/s2';

test('PM7-204 | PM-R7 第 5 項 提問深層連結', {
  annotation: [{ type: 'case_id', description: 'PM7-204' }, { type: 'requirement_id', description: 'PM-R7' }],
}, async ({ page, request }) => {
  test.setTimeout(360_000);
  const { projectId } = await seedBoard(request, `PM7-204-${Date.now()}`);
  const op = await engineLogin(request, 'operator');
  const agent = registerFleetAgent(tmpDir('pm7-204'), 'codex-ai01', [projectId], ['dev']);
  const task = await readyTask(op, projectId, '等待提問');
  try {
    startFleetRunner(agent, 'ask_then_success');
    await pollUntil(() => op.task(task.id), t => !!t.open_question_id,
      { timeoutMs: 120_000, message: '等待 agent 提問' });
    await webLogin(page, 'operator');
    await page.setViewportSize({ width: 1024, height: 320 });
    await page.goto(`${engineUrl()}/tasks/${task.id}#questions`);
    const panel = page.getByTestId('question-panel');
    await expect(panel).toBeInViewport();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForResponse(r => r.url().endsWith(`/tasks/${task.id}/questions`));
    await page.waitForResponse(r => r.url().endsWith(`/tasks/${task.id}`));
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    // FIX-X3 minor 1：第一次沒有提問，輪詢才出現時保留閱讀位置。
    let show = false;
    await page.route(`**/api/v1/tasks/${task.id}/questions`, route =>
      show ? route.continue() : route.fulfill({ json: { items: [] } }));
    await page.reload();
    await expect(page.getByTestId('task-head')).toBeVisible();
    await page.waitForResponse(r => r.url().endsWith(`/tasks/${task.id}/questions`));
    await page.waitForResponse(r => r.url().endsWith(`/tasks/${task.id}`));
    show = true;
    await expect(panel).toBeVisible({ timeout: 10000 });
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
  } finally {
    stopFleetRunner(agent);
  }
});
