// PM5-2 收件匣：提問的項目帶你到任務頁的提問區 (PM5-R10 「抵達正確的頁面與區塊」; ADR-0028 §6; extension case, not in the frozen
// catalog: dev regression).
// Given 一個會先提問的開發 agent 提了一個問題（operator 可以回答）
// When operator 在收件匣點那一列
// Then 到該任務的頁面，提問面板在畫面內（不用自己捲動去找），而且那個項目變成已讀
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, pollUntil, seedBoard, webLogin } from '../support/s1';
import { readyTask, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir } from '../support/s2';

type Item = { key: string; type: string; title: string; unread: boolean; link: string };
type Inbox = { items: Item[]; unread_count: number };

test('PM5-2 | 收件匣：提問項目開到任務頁的提問區', {
  annotation: [{ type: 'case_id', description: 'PM5-2' }, { type: 'requirement_id', description: 'PM5-R10' }],
}, async ({ page, request }, info) => {
  test.setTimeout(360_000);
  const label = `PM5-2-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const agent = registerFleetAgent(tmpDir('pm5-2'), 'codex-ai01', [seeded.projectId], ['dev']);
  const task = await readyTask(op, seeded.projectId, `${label} 需要澄清的任務`);
  try {
    startFleetRunner(agent, 'ask_then_success');
    const asked = await pollUntil(() => op.task(task.id), (t) => t.state === 'NEEDS_ATTENTION' && !!t.open_question_id,
      { timeoutMs: 120_000, message: 'precondition: the agent asked a question' });
    const key = `question:${asked.open_question_id}`;
    await pollUntil(() => op.ok<Inbox>('/me/inbox'), (b) => b.items.some((i) => i.key === key && i.unread),
      { timeoutMs: 30_000, message: 'precondition: the question is an unread item of the operator' });

    await webLogin(page, 'operator');
    await page.goto(`${engineUrl()}/inbox`);
    const row = page.locator(`[data-testid="inbox-row"][data-key="${key}"]`);
    await expect(row).toHaveAttribute('data-type', 'question');
    await expect(row).toContainText('提問');
    await expect(page.locator(`[data-testid="inbox-row"][data-key^="attention:"]`).filter({ hasText: `${label} 需要澄清的任務` }),
      'a question is one item, not also a 需要處理 item').toHaveCount(0);
    await checkpoint(page, info, '01-inbox-question');

    await row.getByTestId('inbox-open').click();
    await expect(page).toHaveURL(new RegExp(`/tasks/${task.id}(#.*)?$`));
    const panel = page.getByTestId('question-panel');
    await expect(panel).toContainText('Choose the output format');
    await expect(panel, 'the question area is on screen without scrolling').toBeInViewport({ ratio: 0.9 });
    expect((await op.ok<Inbox>('/me/inbox')).items.find((i) => i.key === key)?.unread, 'opening marked it read').toBe(false);
    await checkpoint(page, info, '02-question-area');
  } finally {
    stopFleetRunner(agent);
  }
});
