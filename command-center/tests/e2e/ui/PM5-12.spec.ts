// PM5-12 收件匣：提問的資料晚到，任務頁仍會捲到提問區 (PM5-R10 「抵達正確的頁面與區塊」; FIX-W7 第 5 項; extension case, not in the
// frozen catalog: dev regression).
// Given 一個會先提問的開發 agent 提了一個問題；任務頁的提問資料要 7 秒以上才回來（測試攔截 GET /tasks/<id>/questions，延遲後
//       照樣送到真的 Engine）；視窗很矮，提問面板一開始在畫面外
// When operator 在收件匣點那一列，之後不碰滑鼠與鍵盤
// Then 6 秒時面板還沒出現；資料回來、面板畫出來之後，頁面自己捲到面板（面板在畫面內，而且頁面確實捲動過）
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, pollUntil, seedBoard, webLogin } from '../support/s1';
import { readyTask, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir } from '../support/s2';

type Item = { key: string; type: string; unread: boolean };
type Inbox = { items: Item[]; unread_count: number };

test('PM5-12 | 收件匣：提問資料晚到仍定位到提問區', {
  annotation: [{ type: 'case_id', description: 'PM5-12' }, { type: 'requirement_id', description: 'PM5-R10' }],
}, async ({ page, request }, info) => {
  test.setTimeout(360_000);
  const label = `PM5-12-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const agent = registerFleetAgent(tmpDir('pm5-12'), 'codex-ai01', [seeded.projectId], ['dev']);
  const task = await readyTask(op, seeded.projectId, `${label} 需要澄清的任務`);
  try {
    startFleetRunner(agent, 'ask_then_success');
    const asked = await pollUntil(() => op.task(task.id), (t) => t.state === 'NEEDS_ATTENTION' && !!t.open_question_id,
      { timeoutMs: 120_000, message: 'precondition: the agent asked a question' });
    const key = `question:${asked.open_question_id}`;
    await pollUntil(() => op.ok<Inbox>('/me/inbox'), (b) => b.items.some((i) => i.key === key),
      { timeoutMs: 30_000, message: 'precondition: the question is an item of the operator' });

    let open: () => void = () => undefined;
    const late = new Promise<void>((done) => { open = done; });
    await page.route(`**/api/v1/tasks/${task.id}/questions`, async (route) => { await late; await route.continue(); });

    await webLogin(page, 'operator');
    await page.setViewportSize({ width: 1024, height: 300 });
    await page.goto(`${engineUrl()}/inbox?type=question`);
    const row = page.locator(`[data-testid="inbox-row"][data-key="${key}"]`);
    await expect(row).toBeVisible();
    await row.getByTestId('inbox-open').click();
    await expect(page).toHaveURL(new RegExp(`/tasks/${task.id}(#.*)?$`));
    await expect(page.getByTestId('task-head')).toBeVisible();
    const panel = page.getByTestId('question-panel');
    await page.waitForTimeout(6_000);
    await expect(panel, 'precondition: after 6 s the question area is not drawn yet').toHaveCount(0);
    expect(await page.evaluate(() => window.scrollY), 'precondition: the page is at the top').toBe(0);
    await checkpoint(page, info, '01-question-data-is-late');

    open();
    await expect(panel).toContainText('Choose the output format');
    await expect(panel, 'the question area is brought into view').toBeInViewport();
    expect(await page.evaluate(() => window.scrollY),
      'the page was scrolled to it (precondition of this check: the area starts below a 300 px window)').toBeGreaterThan(0);
    await checkpoint(page, info, '02-question-area');
  } finally {
    stopFleetRunner(agent);
  }
});
