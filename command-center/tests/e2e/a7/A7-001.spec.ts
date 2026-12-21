// A7-001 在任務頁人工指定開發 agent (ADR-0021; development regression, not in the frozen catalog).
// Given 同專案兩個在線的開發 agent 與一個暫停中的任務
// When operator 在任務頁選 agent B 套用、改回自動派工、再選回 B，然後放行任務
// Then 任務頁顯示「指定：B」、API 的 pinned_agent 跟著改；放行後只有 B 領取（A 閒置也不會拿走）；派工後下拉選單鎖定
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, pollUntil, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import { attemptsOf, command, heldTask, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir } from '../support/s2';

test('A7-001 | 任務頁人工指定開發 agent', {
  annotation: [{ type: 'case_id', description: 'A7-001' }, { type: 'requirement_id', description: 'ADR-0021' }],
}, async ({ page, request }, info) => {
  test.setTimeout(360_000);
  const label = `A7-001-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const dir = tmpDir('a7-001');
  const a = registerFleetAgent(dir, 'codex-ai01', [seeded.projectId], ['dev']);
  const b = registerFleetAgent(dir, 'codex-ai02', [seeded.projectId], ['dev']);
  const task = await heldTask(op, seeded.projectId, `${label} 指定給 B`);

  try {
    startFleetRunner(a, 'success');
    startFleetRunner(b, 'success');
    await webLogin(page, 'operator');
    await page.goto(taskPageUrl(seeded.projectId, task.id));
    const select = page.getByTestId('assign-select');
    const apply = page.getByTestId('assign-apply');
    const shown = page.getByTestId('assigned-agent');
    await expect(shown).toHaveText('自動派工');
    await expect(select.locator(`option[value="${a.agentId}"]`), 'agent A is offered').toHaveCount(1, { timeout: 60_000 });
    await expect(select.locator(`option[value="${b.agentId}"]`), 'agent B is offered').toHaveCount(1, { timeout: 60_000 });
    await expect(apply, 'nothing to apply yet').toBeDisabled();

    await select.selectOption(b.agentId);
    await apply.click();
    await expect(shown).toHaveText(`指定：${b.unixUser}`);
    expect((await op.task(task.id)).pinned_agent).toBe(b.agentId);
    await checkpoint(page, info, '01-assigned-to-b');

    await select.selectOption('');
    await apply.click();
    await expect(shown).toHaveText('自動派工');
    expect((await op.task(task.id)).pinned_agent ?? null).toBeNull();

    await select.selectOption(b.agentId);
    await apply.click();
    await expect(shown).toHaveText(`指定：${b.unixUser}`);

    expect((await command(op, task.id, 'ready')).status).toBe(200);
    await pollUntil(() => op.task(task.id), (t) => t.state === 'REVIEW_QUEUED', { timeoutMs: 150_000, message: 'the pinned agent finishes the dev stage' });
    expect(attemptsOf(task.id).map((x) => x.agent_id), 'only agent B worked on it, although A was idle').toEqual([b.agentId]);

    await page.goto(taskPageUrl(seeded.projectId, task.id));
    await expect(page.getByTestId('assign-select'), 'the assignment is locked once dispatched').toBeDisabled();
    await expect(page.getByTestId('assigned-agent')).toHaveText(`指定：${b.unixUser}`);
    await checkpoint(page, info, '02-locked-after-dispatch');
  } finally {
    stopFleetRunner(a);
    stopFleetRunner(b);
  }
});
