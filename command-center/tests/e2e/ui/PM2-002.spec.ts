// PM2-002 任務頁：篩選、網址、上一頁、搜尋、沒有結果 (PM-2 R2, R3, R5, R8, R15; ADR-0028 §3; extension case, not in the frozen
// catalog: dev regression).
// Given 一個專案有 執行中 1 個、可派工 2 個（其中一個 P0，標題含「登入」）、草稿 1 個（標題含「登入」）
// When operator 在任務頁加上與移除篩選、重新整理、按上一頁、搜尋標題、篩選到沒有結果
// Then 「狀態：執行中」只剩執行中的任務、有 chip、網址含 state=RUNNING，重新整理後相同，上一頁回到未篩選；
//      同一欄位兩個值是「或」、不同欄位是「且」；連改兩次篩選後按兩次上一頁依序回到前兩個畫面；
//      搜尋框打五個字後按一次上一頁就離開這次搜尋；搜尋「登入」只列出標題含「登入」的任務，清空後恢復；
//      沒有結果時顯示「沒有符合的任務」與「清除篩選」，按了恢復
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, checkpoint } from '../support/fixtures';
import { draftTask, engineLogin, engineUrl, pollUntil, seedBoard, webLogin } from '../support/s1';
import { readyTask, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir } from '../support/s2';
import type { Page } from '@playwright/test';

const rows = (page: Page) => page.getByTestId('task-row');
const ids = (page: Page) => rows(page).evaluateAll((els) => els.map((e) => e.getAttribute('data-task-id')!).sort());
const states = (page: Page) => rows(page).evaluateAll((els) => els.map((e) => e.getAttribute('data-state')!));
const chip = (page: Page, field: string) => page.locator(`[data-testid=filter-chip][data-field="${field}"]`);
const settled = (page: Page) => expect(page.getByTestId('tasks-list')).toHaveAttribute('aria-busy', 'false');

/** ＋篩選 → field → tick the values → Esc. */
async function pick(page: Page, field: string, values: string[]) {
  await page.getByTestId('filter-menu').click();
  await page.locator(`[data-testid=filter-field][data-field="${field}"]`).click();
  for (const v of values) await page.locator(`[data-testid=filter-option][data-value="${v}"]`).click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('filter-menu-panel')).toHaveCount(0);
}

test('PM2-002 | 任務頁：篩選、搜尋與瀏覽器上一頁', {
  annotation: [{ type: 'case_id', description: 'PM2-002' }, { type: 'requirement_id', description: 'PM2-R2' },
    { type: 'requirement_id', description: 'PM2-R3' }, { type: 'requirement_id', description: 'PM2-R5' },
    { type: 'requirement_id', description: 'PM2-R8' }, { type: 'requirement_id', description: 'PM2-R15' }],
}, async ({ page, request }, info) => {
  test.setTimeout(300_000);
  const label = `PM2-002-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const op = await engineLogin(request, 'operator');
  const dir = tmpDir('pm2-002');
  const agent = registerFleetAgent(dir, 'claude-ai01', [seeded.projectId], ['dev']);
  const barrier = path.join(dir, 'release');
  const running = await readyTask(op, seeded.projectId, `${label} 匯出報表`);
  try {
    startFleetRunner(agent, 'barrier', { barrier }); // holds the first task in RUNNING; one agent runs one attempt, the rest stay READY
    await pollUntil(() => op.task(running.id), (t) => t.state === 'RUNNING', { timeoutMs: 60_000, message: 'first task RUNNING' });
    const readyP0 = await readyTask(op, seeded.projectId, `${label} 登入頁面`, { priority: 0 });
    const readyP3 = await readyTask(op, seeded.projectId, `${label} 通知設定`, { priority: 3 });
    const draft = await draftTask(op, seeded.projectId, `${label} 登入 API`);
    const everything = [running.id, readyP0.id, readyP3.id, draft.id].sort();
    const base = `${engineUrl()}/tasks?project_id=${seeded.projectId}`;

    await webLogin(page, 'operator');
    await page.goto(base);
    await expect(rows(page)).toHaveCount(4);

    // R2: 狀態：執行中
    await pick(page, 'state', ['RUNNING']);
    await expect(page).toHaveURL(/[?&]state=RUNNING(&|$)/);
    await expect(rows(page)).toHaveCount(1);
    expect(await ids(page)).toEqual([running.id]);
    await expect(chip(page, 'state')).toContainText('狀態：執行中');
    await checkpoint(page, info, '01-state-running');
    await page.reload();
    await expect(rows(page)).toHaveCount(1);
    expect(await ids(page), 'the same screen after reload').toEqual([running.id]);
    await expect(chip(page, 'state')).toContainText('狀態：執行中');
    await expect(page).toHaveURL(/[?&]state=RUNNING(&|$)/);
    await page.goBack();
    await expect(page).not.toHaveURL(/state=/);
    await expect(rows(page)).toHaveCount(4);
    await expect(chip(page, 'state')).toHaveCount(0);

    // R3 + R15: two changes of the filter are two history entries
    await pick(page, 'state', ['RUNNING']);
    await expect(rows(page)).toHaveCount(1);
    await pick(page, 'state', ['READY']);
    await expect(page).toHaveURL(/state=RUNNING&state=READY/);
    await expect(rows(page), 'two values of one field are OR').toHaveCount(3);
    expect(await ids(page)).toEqual([running.id, readyP0.id, readyP3.id].sort());
    expect(new Set(await states(page))).toEqual(new Set(['RUNNING', 'READY']));
    await expect(chip(page, 'state')).toContainText('狀態：執行中、可派工');
    await pick(page, 'priority', ['0']);
    await expect(page).toHaveURL(/priority=0/);
    await expect(rows(page), 'different fields are AND').toHaveCount(1);
    expect(await ids(page)).toEqual([readyP0.id]);
    await expect(chip(page, 'priority')).toContainText('優先度：P0');
    await checkpoint(page, info, '02-or-and');
    await page.goBack();
    await expect(page).not.toHaveURL(/priority=/);
    await expect(rows(page), 'one step back: the two states').toHaveCount(3);
    await page.goBack();
    await expect(page).toHaveURL(/state=RUNNING(&|$)/);
    await expect(page).not.toHaveURL(/state=READY/);
    await expect(rows(page), 'two steps back: 執行中 only').toHaveCount(1);
    await page.goBack();
    await expect(page).not.toHaveURL(/state=/);
    await expect(rows(page)).toHaveCount(4);

    // chip ✕ removes one field; 清除全部 removes the rest
    await pick(page, 'state', ['READY']);
    await pick(page, 'priority', ['3']);
    await expect(rows(page)).toHaveCount(1);
    await chip(page, 'priority').getByTestId('filter-chip-remove').click();
    await expect(rows(page)).toHaveCount(2);
    await page.getByTestId('filter-clear').click();
    await expect(page).not.toHaveURL(/state=|project_id=/);
    await expect(page.getByTestId('filter-chips')).toHaveCount(0);

    // R15: five typed characters are one search, not five history entries
    await page.goto(base);
    await expect(rows(page)).toHaveCount(4);
    await pick(page, 'state', ['READY']);
    await expect(rows(page)).toHaveCount(2);
    const box = page.getByTestId('tasks-search');
    await box.click();
    await box.pressSequentially('abcde', { delay: 120 });
    await expect(page).toHaveURL(/[?&]q=abcde(&|$)/);
    await expect(page.getByTestId('tasks-empty')).toBeVisible();
    await page.goBack();
    await expect(page, 'one step back leaves the search').not.toHaveURL(/q=/);
    await expect(box).toHaveValue('');
    await expect(rows(page)).toHaveCount(4);

    // R5: search the title
    await box.fill('登入');
    await expect(page).toHaveURL(/[?&]q=/);
    await expect(rows(page)).toHaveCount(2);
    expect(await ids(page)).toEqual([readyP0.id, draft.id].sort());
    for (const title of await page.getByTestId('task-link').allTextContents()) expect(title).toContain('登入');
    await checkpoint(page, info, '03-search');
    await box.fill('');
    await expect(page).not.toHaveURL(/q=/);
    await expect(rows(page)).toHaveCount(4);
    expect(await ids(page)).toEqual(everything);

    // R8: nothing matches
    await pick(page, 'state', ['DONE']);
    const empty = page.getByTestId('tasks-empty');
    await expect(empty).toContainText('沒有符合的任務');
    await expect(rows(page)).toHaveCount(0);
    await checkpoint(page, info, '04-empty');
    await empty.getByRole('button', { name: '清除篩選' }).click();
    await expect(empty).toHaveCount(0);
    await expect(page).not.toHaveURL(/state=/);
    await expect(rows(page).first()).toBeVisible();
    await settled(page);
  } finally {
    if (!fs.existsSync(barrier)) fs.writeFileSync(barrier, 'go');
    stopFleetRunner(agent);
  }
});
