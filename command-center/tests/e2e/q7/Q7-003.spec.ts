// Q7-003 回答畫面的防呆：暫時性錯誤不清掉草稿、「會改變需求」留下說明且不讓 agent 續跑、重送沿用同一個 Idempotency-Key
// (ADR-0020; R4-M2, R4-m2, R4-m4, R8-N1; development regression, not in the frozen catalog).
// Given agent 提了一題，operator 在任務頁打了一半的回答
// When 任務與問題的輪詢各回 502（HTML）
// Then 問題面板還在、已打的字還在、出現錯誤橫幅；恢復後橫幅消失
// When 勾「這個回答會改變需求」並寫下要改的內容送出，但第一次的回應被丟掉、再按一次
// Then 兩次請求的 Idempotency-Key 相同；任務留在 NEEDS_ATTENTION；面板與問答紀錄顯示要修改的內容；輸入框已清空
// When 之後正常選項回答
// Then 任務續跑到 REVIEW_QUEUED，要修改的內容仍留在紀錄
import { test, expect } from '../support/fixtures';
import { engineLogin, pollUntil, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import { readyTask, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir } from '../support/s2';

test('Q7-003 | 回答畫面：錯誤時保留草稿、需求變更留下說明、重送不重複', {
  annotation: [{ type: 'case_id', description: 'Q7-003' }, { type: 'requirement_id', description: 'ADR-0020' }],
}, async ({ page, request, consoleGuard }) => {
  test.setTimeout(360_000);
  consoleGuard.allow(/502 \(Bad Gateway\)|ERR_CONNECTION_RESET/, 'this test injects gateway errors and a lost response');
  const label = `Q7-003-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const agent = registerFleetAgent(tmpDir('q7-003'), 'codex-ai01', [seeded.projectId], ['dev']);
  const task = await readyTask(op, seeded.projectId, `${label} 需求可能要改`);

  try {
    startFleetRunner(agent, 'ask_then_success');
    await pollUntil(() => op.task(task.id), (t) => t.state === 'NEEDS_ATTENTION', { timeoutMs: 120_000, message: 'the agent asks' });
    await webLogin(page, 'operator');
    await page.goto(taskPageUrl(seeded.projectId, task.id));
    const text = page.getByTestId('question-text');
    await expect(page.getByTestId('question-panel')).toBeVisible();
    await text.fill('打到一半的回答');

    // transient gateway errors on both polls: the draft and the panel survive
    const polls = new RegExp(`/api/v1/tasks/${task.id}(/questions)?$`);
    let failed = 0;
    await page.route(polls, async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      failed += 1;
      await route.fulfill({ status: 502, contentType: 'text/html', body: '<html><body>Bad Gateway</body></html>' });
    });
    await expect(page.getByTestId('error-banner')).toBeVisible();
    await expect.poll(() => failed, { message: 'both polls failed at least once' }).toBeGreaterThanOrEqual(2);
    await expect(page.getByTestId('question-panel')).toBeVisible();
    await expect(text).toHaveValue('打到一半的回答');
    await page.unroute(polls);
    await expect(page.getByTestId('error-banner')).toHaveCount(0);
    await expect(text).toHaveValue('打到一半的回答');

    // spec change: the first response is lost, the operator clicks again
    await page.getByTestId('question-spec-change').check();
    await text.fill('匯出格式要再加 XML');
    const keys: string[] = [];
    const answer = new RegExp(`/api/v1/tasks/${task.id}/questions/[^/]+/answer$`);
    await page.route(answer, async (route) => {
      keys.push(route.request().headers()['idempotency-key'] ?? '');
      if (keys.length === 1) { await route.fetch(); return route.abort('connectionreset'); } // processed by the server, response lost
      return route.fallback();
    });
    await page.getByTestId('question-submit').click();
    await expect.poll(() => keys.length).toBe(1);
    const panel = page.getByTestId('question-panel');
    await expect(panel, 'the stored note shows up through polling').toContainText('要修改的內容：匯出格式要再加 XML');
    await expect(text, 'the note does not stay in the field where it could be sent as the answer').toHaveValue('');
    await page.unroute(answer);
    expect(keys[0], 'the request carries an idempotency key').toMatch(/^web-/);

    expect((await op.task(task.id)).state, 'a spec change does not let the agent continue').toBe('NEEDS_ATTENTION');
    await expect(page.getByTestId('question-spec-change')).toBeDisabled();
    const row = page.getByTestId('question-row').first();
    await expect(row).toHaveAttribute('data-state', 'open');
    await expect(row).toContainText('需要修改規格');
    await expect(row).toContainText('要修改的內容：匯出格式要再加 XML');

    // a normal answer afterwards still works and the note stays on record
    await page.getByTestId('question-option').first().check();
    await page.getByTestId('question-submit').click();
    await pollUntil(() => op.task(task.id), (t) => t.state === 'REVIEW_QUEUED', { timeoutMs: 150_000, message: 'the agent resumes after the answer' });
    await page.goto(taskPageUrl(seeded.projectId, task.id));
    const done = page.getByTestId('question-row').first();
    await expect(done).toHaveAttribute('data-state', 'answered');
    await expect(done).toContainText('要修改的內容：匯出格式要再加 XML');
  } finally {
    stopFleetRunner(agent);
  }
});
