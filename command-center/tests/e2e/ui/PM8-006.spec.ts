// PM8-006 預覽面板顯示未回答的提問與「前往回答」，點了到任務頁的提問區 (PM-8 R9; ADR-0028 §9; extension case, not in the frozen
// catalog: dev regression). Needs X1's mount of <PeekPanel> (§4.1) and X3's positioning on `#questions` (§4.2).
// Given 一個會先提問的開發 agent 對某任務提了一個問題
// When operator 在任務清單聚焦那一列按 Space，再點面板裡的「前往回答」
// Then 面板列出問題文字與「前往回答」，最近的 attempt 也在面板裡；點了到 /tasks/<id>#questions，提問面板在畫面內
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, pollUntil, seedBoard, webLogin } from '../support/s1';
import { readyTask, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir } from '../support/s2';

type Question = { id: string; prompt: string; state: string };

test('PM8-006 | 預覽：未回答的提問', {
  annotation: [{ type: 'case_id', description: 'PM8-006' }, { type: 'requirement_id', description: 'PM8-R9' }],
}, async ({ page, request }, info) => {
  test.setTimeout(360_000);
  const label = `PM8-006-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const agent = registerFleetAgent(tmpDir('pm8-006'), 'codex-ai01', [seeded.projectId], ['dev']);
  const task = await readyTask(op, seeded.projectId, `${label} 需要澄清的任務`);
  try {
    startFleetRunner(agent, 'ask_then_success');
    const asked = await pollUntil(() => op.task(task.id), (t) => !!t.open_question_id,
      { timeoutMs: 120_000, message: 'precondition: the agent asked a question' });
    const q = (await op.ok<{ items: Question[] }>(`/tasks/${task.id}/questions`)).items.find((x) => x.id === asked.open_question_id)!;
    expect(q.state).toBe('open');

    await webLogin(page, 'operator');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${engineUrl()}/tasks?project_id=${seeded.projectId}`);
    const row = page.locator(`tr[data-task-id="${task.id}"]`);
    await row.focus();
    await page.keyboard.press(' ');
    const panel = page.getByTestId('peek-panel');
    await expect(panel).toHaveAttribute('data-peek-task', task.id);
    const question = panel.getByTestId('peek-question');
    await expect(question).toHaveCount(1);
    await expect(question).toContainText(q.prompt);
    await expect(panel.getByTestId('peek-attempt').first()).toBeVisible();
    await checkpoint(page, info, '01-peek-question');

    await question.getByTestId('peek-answer').click();
    await expect(page).toHaveURL(new RegExp(`/tasks/${task.id}#questions$`));
    const area = page.getByTestId('question-panel');
    await expect(area).toContainText(q.prompt);
    await expect(area, 'the question area is on screen').toBeInViewport({ ratio: 0.5 });
    await checkpoint(page, info, '02-question-area');
  } finally {
    stopFleetRunner(agent);
  }
});
