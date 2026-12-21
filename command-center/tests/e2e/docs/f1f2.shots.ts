// Screenshots for docs/USER-GUIDE.md §12 (等待處理與卡片問答、人工指定 agent), taken from the real app on the isolated ccs1 stack.
// Not an acceptance case: no evidence, no gate. Uses the stack's test operator; it only writes the 18*/19* pictures.
//
//   cd command-center; set -a; . .state/s1.env; set +a
//   CC_STAGE=S1 CC_ENV_FILE=$PWD/.state/s1.env E2E_BASE_URL=http://127.0.0.1:$CC_PLANKA_PORT \
//     npx playwright test -c tests/e2e/docs/playwright.config.ts f1f2
import { test, expect, type Page } from '@playwright/test';
import path from 'node:path';
import { boardUrl, engineAdmin, engineLogin, PlankaS1, plankaUiLogin, pollUntil, ROOT, seedBoard, taskPageUrl, webLogin } from '../support/s1';
import { command, heldTask, readyTask, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir } from '../support/s2';

const OUT = process.env.GUIDE_OUT ?? path.join(ROOT, 'docs', 'user-guide', 'img');

async function shot(page: Page, name: string, fullPage = false) {
  await page.waitForTimeout(800);
  const sync = page.getByTestId('sync-status');
  if (await sync.count()) await expect(sync).toHaveAttribute('data-state', 'live', { timeout: 120_000 });
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage });
}

test('user guide screenshots: waiting column, card Q&A, manual assignment', async ({ page, request, browser }) => {
  const seeded = await seedBoard(request, '報表匯出');
  const pkApi = await PlankaS1.login(request);
  const waiting = String(engineAdmin('board-add-waiting', '--project-id', seeded.projectId, '--create').list_id);
  const op = await engineLogin(request, 'operator');
  const dir = tmpDir('guide-f1f2');
  const a = registerFleetAgent(dir, 'codex-ai01', [seeded.projectId], ['dev']);
  const b = registerFleetAgent(dir, 'codex-ai02', [seeded.projectId], ['dev']);
  const pinned = await heldTask(op, seeded.projectId, '報表排程設定');
  const task = await readyTask(op, seeded.projectId, '匯出月報表');

  try {
    startFleetRunner(a, 'ask_then_success');
    const asked = await pollUntil(() => op.task(task.id), (t) => t.state === 'NEEDS_ATTENTION', { timeoutMs: 120_000, message: 'the agent asks' });
    const cardId = String((await pollUntil(() => op.task(asked.id), (t) => !!t.planka_card_id, { timeoutMs: 120_000, message: 'the task has a card' })).planka_card_id);
    await pollUntil(() => pkApi.card(cardId), (c) => c.listId === waiting, { timeoutMs: 60_000, message: 'card in 等待處理' });
    await pollUntil(() => pkApi.comments(cardId), (cs) => cs.some((c) => c.text.includes('cc-question:')), { timeoutMs: 60_000, message: 'question note' });

    await webLogin(page, 'operator');
    await page.goto(taskPageUrl(seeded.projectId, task.id));
    await expect(page.getByTestId('question-panel')).toBeVisible();
    await page.getByTestId('question-option').nth(1).check();
    await page.getByTestId('question-text').fill('下游系統只讀 JSON');
    await shot(page, '18-question-panel', true);

    const pk = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-TW', timezoneId: 'Asia/Taipei' });
    await plankaUiLogin(pk);
    await pk.goto(boardUrl(seeded.boardId));
    await pk.waitForTimeout(2000);
    await shot(pk, '18b-planka-waiting-board');
    await pk.getByText('匯出月報表').first().click();
    await pk.waitForTimeout(1500);
    await shot(pk, '18c-planka-question-card');
    await pk.close();

    await page.getByTestId('question-submit').click();
    await pollUntil(() => op.task(task.id), (t) => t.state === 'REVIEW_QUEUED', { timeoutMs: 150_000, message: 'the agent resumes' });
    await page.goto(taskPageUrl(seeded.projectId, task.id));
    await expect(page.getByTestId('question-row').first()).toHaveAttribute('data-state', 'answered');
    await shot(page, '18d-question-history', true);

    startFleetRunner(b, 'success');
    await page.goto(taskPageUrl(seeded.projectId, pinned.id));
    const select = page.getByTestId('assign-select');
    await expect(select.locator(`option[value="${b.agentId}"]`)).toHaveCount(1, { timeout: 60_000 });
    await select.selectOption(b.agentId);
    await page.getByTestId('assign-apply').click();
    await expect(page.getByTestId('assigned-agent')).toHaveText(`指定：${b.unixUser}`);
    await shot(page, '19-assign-agent');
    await command(op, pinned.id, 'cancel');
  } finally {
    stopFleetRunner(a);
    stopFleetRunner(b);
  }
});
