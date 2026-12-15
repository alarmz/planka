// B0-001 原生看板 baseline (FR-B0-001, owner W4, profile fake, mode ui).
// Given 隔離 Planka 已啟動且 seeded 使用者可登入
// When 登入、建專案/清單/卡片、拖卡、留言、上傳附件、刷新
// Then 資料與附件正確保存，權限與原生操作無退化
import { test, expect, checkpoint, uiLogin, PlankaApi, rbdDrag } from '../support/fixtures';

const ATTACHMENT = { name: 'b0-001-evidence.txt', mimeType: 'text/plain', buffer: Buffer.from('B0-001 synthetic attachment\n') };

test('B0-001 | 原生看板 baseline', {
  annotation: [{ type: 'case_id', description: 'B0-001' }, { type: 'requirement_id', description: 'FR-B0-001' }],
}, async ({ page, request }, info) => {
  const suffix = `${Date.now()}`;
  const projectName = `B0-001 專案 ${suffix}`;
  const boardName = `看板 ${suffix}`;
  const cardName = `卡片 ${suffix}`;
  const comment = `留言 ${suffix}`;
  const modal = page.locator('.ui.modal');

  await uiLogin(page);
  await checkpoint(page, info, '01-logged-in');

  // Project
  await page.getByRole('button', { name: '創建專案' }).first().click();
  await modal.getByRole('textbox').first().fill(projectName);
  await modal.getByRole('button', { name: '創建專案' }).click();
  await expect(page).toHaveURL(/\/projects\//);
  await checkpoint(page, info, '02-project-created');

  // Board
  await page.getByRole('button', { name: '創建看板' }).first().click();
  const popup = page.locator('.ui.popup');
  await popup.getByRole('textbox').first().fill(boardName);
  await popup.getByRole('button', { name: '創建看板' }).click();
  await expect(page).toHaveURL(/\/boards\//);
  // Planka opens board settings for a new board; close it (native behaviour).
  await expect(modal).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(modal).toBeHidden();
  await checkpoint(page, info, '03-board-created');

  // Two lists
  for (const listName of ['待辦', '進行中']) {
    const addList = page.getByRole('button', { name: /添加列表|添加另一個列表/ });
    if (await addList.isVisible()) await addList.click();
    await page.getByPlaceholder('輸入列表標題...').fill(listName);
    await page.getByPlaceholder('輸入列表標題...').press('Enter');
    await expect(page.getByText(listName, { exact: true })).toBeVisible();
  }
  await page.keyboard.press('Escape');
  await checkpoint(page, info, '04-lists-created');

  // Card in first list
  const firstList = page.locator('[data-rbd-draggable-id]').filter({ hasText: '待辦' }).first();
  await firstList.getByRole('button', { name: /添加卡片/ }).click();
  await page.getByPlaceholder('輸入卡片標題...').fill(cardName);
  await page.getByPlaceholder('輸入卡片標題...').press('Enter');
  await page.keyboard.press('Escape');
  // innermost handle = the card itself (list handles also contain the card text)
  const card = page.locator('[data-rbd-drag-handle-draggable-id]').filter({ hasText: cardName }).last();
  await expect(card).toBeVisible();
  await checkpoint(page, info, '05-card-created');

  // Drag card to second list (mouse sensor; positions derived from locators).
  const secondList = page.locator('[data-rbd-draggable-id]').filter({ hasText: '進行中' }).first();
  await rbdDrag(page, card, secondList);
  await expect(secondList.getByText(cardName)).toBeVisible();
  await checkpoint(page, info, '06-card-dragged');

  // Open card: comment + attachment
  await card.click();
  await expect(modal).toBeVisible();
  await modal.getByPlaceholder('編寫評論...').click();
  await modal.getByPlaceholder('編寫評論...').fill(comment);
  await modal.getByRole('button', { name: '添加評論' }).click();
  await expect(modal.getByText(comment)).toBeVisible();
  await checkpoint(page, info, '07-comment-added');

  await modal.getByRole('button', { name: /附件/ }).first().click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByText('來自電腦').click();
  await (await chooser).setFiles(ATTACHMENT);
  await expect(modal.getByText(ATTACHMENT.name)).toBeVisible();
  await checkpoint(page, info, '08-attachment-added');

  // Refresh and verify UI persistence
  await page.reload();
  await expect(modal.getByText(comment)).toBeVisible();
  await expect(modal.getByText(ATTACHMENT.name)).toBeVisible();
  await checkpoint(page, info, '09-after-refresh');

  // Independent server-side verification (API, not UI text).
  const api = await PlankaApi.login(request);
  const projects = await api.get('/api/projects');
  const project = projects.items.find((p: { name: string }) => p.name === projectName);
  expect(project, 'project persisted').toBeTruthy();
  const board = projects.included.boards.find((b: { projectId: string; name: string }) => b.projectId === project.id && b.name === boardName);
  expect(board, 'board persisted').toBeTruthy();
  const boardData = await api.get(`/api/boards/${board.id}`);
  const lists = boardData.included.lists.filter((l: { name: string | null }) => l.name === '待辦' || l.name === '進行中');
  expect(lists.map((l: { name: string }) => l.name).sort()).toEqual(['待辦', '進行中']);
  const target = lists.find((l: { name: string }) => l.name === '進行中');
  const cards = boardData.included.cards.filter((c: { name: string }) => c.name === cardName);
  expect(cards, 'exactly one card, no duplicates').toHaveLength(1);
  expect(cards[0].listId, 'card persisted in dragged-to list').toBe(target.id);
  const cardData = await api.get(`/api/cards/${cards[0].id}`);
  const attachments = cardData.included.attachments.filter((a: { name: string }) => a.name === ATTACHMENT.name);
  expect(attachments).toHaveLength(1);
  const comments = await api.get(`/api/cards/${cards[0].id}/comments`);
  expect(comments.items.filter((c: { text: string }) => c.text === comment)).toHaveLength(1);
  // Attachment bytes round-trip
  const url: string = attachments[0].data.url;
  // File downloads authenticate via the browser session cookie (Planka design), so use the page's context.
  const dl = await page.request.get(new URL(url).pathname);
  expect(dl.status()).toBe(200);
  expect(Buffer.from(await dl.body()).equals(ATTACHMENT.buffer), 'attachment bytes intact').toBeTruthy();
  // Unauthenticated access is rejected (permission non-regression)
  const anon = await request.get(`/api/cards/${cards[0].id}`);
  expect(anon.status()).toBe(401);
  const anonFile = await request.get(new URL(url).pathname);
  expect([401, 403, 404]).toContain(anonFile.status());

  await info.attach('assertion-summary.json', { contentType: 'application/json', body: JSON.stringify({
    case_id: 'B0-001', project_id: project.id, board_id: board.id, card_id: cards[0].id, list_id: target.id,
    attachments: attachments.length, comments: 1 }, null, 2) });
});
