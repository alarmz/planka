// Q7-001 agent 提問 → 卡片進「等待處理」→ 人在任務頁回答 → 任務繼續 (ADR-0020; development regression, not in the frozen catalog).
// Given 六欄看板（含「等待處理」）與一個會先提問的開發 agent
// When agent 提出單選題
// Then 任務 NEEDS_ATTENTION、卡片在「等待處理」欄並有題目留言、總覽顯示「等你回答」、任務頁有問題面板；
//      沒選就送出會被擋；operator 選第 2 項送出後卡片離開「等待處理」、同一個 agent 帶著答案續跑到 REVIEW_QUEUED，
//      提問那次 attempt 是 needs_input（不是失敗），問答紀錄顯示答案
import { test, expect, checkpoint } from '../support/fixtures';
import { engineAdmin, engineLogin, engineUrl, PlankaS1, pollUntil, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import { attemptsOf, readyTask, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir } from '../support/s2';

test('Q7-001 | agent 提問、卡片進等待處理、任務頁回答後續跑', {
  annotation: [{ type: 'case_id', description: 'Q7-001' }, { type: 'requirement_id', description: 'ADR-0020' }],
}, async ({ page, request }, info) => {
  test.setTimeout(360_000);
  const label = `Q7-001-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const pk = await PlankaS1.login(request);
  const waiting = String((await pk.post(`/api/boards/${seeded.boardId}/lists`, { type: 'active', name: '等待處理', position: 65536 * 6 })).item.id);
  engineAdmin('board-add-waiting', '--project-id', seeded.projectId, '--list-id', waiting);
  const op = await engineLogin(request, 'operator');
  const agent = registerFleetAgent(tmpDir('q7-001'), 'codex-ai01', [seeded.projectId], ['dev']);
  const task = await readyTask(op, seeded.projectId, `${label} 需要澄清的任務`);

  try {
    startFleetRunner(agent, 'ask_then_success');
    const asked = await pollUntil(() => op.task(task.id), (t) => t.state === 'NEEDS_ATTENTION',
      { timeoutMs: 120_000, message: 'the task waits for an answer (NEEDS_ATTENTION)' });
    expect(asked.open_question_id, 'the task names its open question').toBeTruthy();
    expect(attemptsOf(task.id).map((a) => a.state), 'the asking attempt is needs_input, not a failure').toEqual(['needs_input']);

    const cardId = String((await pollUntil(() => op.task(task.id), (t) => !!t.planka_card_id, { timeoutMs: 120_000, message: 'the task has a card' })).planka_card_id);
    await pollUntil(() => pk.card(cardId), (c) => c.listId === waiting, { timeoutMs: 60_000, message: 'the card is in 等待處理' });
    const note = (await pollUntil(() => pk.comments(cardId), (cs) => cs.some((c) => c.text.includes(`cc-question:${asked.open_question_id}`)),
      { timeoutMs: 60_000, message: 'the question is posted on the card' })).find((c) => c.text.includes('cc-question:'))!;
    expect(note.text, 'the card note carries the prompt and numbered options').toContain('Choose the output format');
    expect(note.text).toMatch(/1\D+CSV/);
    expect(note.text).toMatch(/2\D+JSON/);

    await webLogin(page, 'operator');
    await page.goto(`${engineUrl()}/`);
    await expect(page.locator('[data-testid="attention-kind"][data-kind="question"]').first(), 'overview: 等你回答').toBeVisible();
    await checkpoint(page, info, '01-overview-waiting-for-answer');

    await page.goto(taskPageUrl(seeded.projectId, task.id));
    const panel = page.getByTestId('question-panel');
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('Choose the output format');
    await expect(page.getByTestId('question-option')).toHaveCount(2);
    await expect(page.getByTestId('attempt-row').first()).toHaveAttribute('data-state', 'needs_input');
    await expect(page.getByTestId('attempt-row').first()).toContainText('等待回答');
    await checkpoint(page, info, '02-question-panel');

    await page.getByTestId('question-submit').click(); // nothing selected: refused, nothing changes
    await expect(page.getByTestId('question-error')).toBeVisible();
    expect((await op.task(task.id)).state, 'an empty answer changes nothing').toBe('NEEDS_ATTENTION');

    await page.getByTestId('question-option').nth(1).check();
    await page.getByTestId('question-text').fill('報表要給下游系統讀');
    await page.getByTestId('question-submit').click();

    const done = await pollUntil(() => op.task(task.id), (t) => t.state === 'REVIEW_QUEUED',
      { timeoutMs: 150_000, message: 'after the answer the agent finishes the dev stage' });
    expect(done.open_question_id ?? null, 'no open question is left').toBeNull();
    const attempts = attemptsOf(task.id);
    expect(attempts.map((a) => a.state)).toEqual(['needs_input', 'succeeded']);
    await pollUntil(() => pk.card(cardId), (c) => c.listId === seeded.lists.review, { timeoutMs: 60_000, message: 'the card left 等待處理' });
    await pollUntil(() => pk.comments(cardId), (cs) => cs.some((c) => c.text.includes('已回答')),
      { timeoutMs: 60_000, message: 'the answer is noted on the card' });

    await page.goto(taskPageUrl(seeded.projectId, task.id));
    await expect(page.getByTestId('question-panel')).toHaveCount(0);
    const row = page.getByTestId('question-row').first();
    await expect(row).toHaveAttribute('data-state', 'answered');
    await expect(row).toContainText('JSON');
    await expect(row).toContainText('報表要給下游系統讀');
    await checkpoint(page, info, '03-answered-history');
  } finally {
    stopFleetRunner(agent);
  }
});
