// PM4-012 儲存對話框：專案選項的載入與重試、送出期間不能關閉 (PM-4 R4, R12; README UX 規則 1、5; reviews PM-RX2 #5 and #7 →
// FIX-X2; extension case, not in the frozen catalog: dev regression).
// Given owner（某個專案的 owner）在任務頁，網址有篩選（狀態＝草稿）
// When 開「儲存檢視」：專案清單（GET /dashboard）先被拖住、再回 500（測試攔截）；輸入名稱後按「重試」；
//      之後送出，而 POST /views 的回應被拖住；送出期間按 Esc 兩次、點對話框外面
// Then 專案清單讀取中有提示（不是和沒有 owner 權限一樣空白）；失敗時有說明與「重試」，名稱還在；重試成功後出現「共用給專案」；
//      送出期間對話框不關（Esc、背景、取消都無效），回應回來後才關、只存了一個 view、它是目前的 view，
//      鍵盤焦點在這個 view 上（沒有掉到 <body>）
import { test, expect, checkpoint } from '../support/fixtures';
import { engineLogin, engineUrl, seedBoard, webLogin } from '../support/s1';
import { grant } from '../support/s3';
import { request as pwRequest, type Route } from '@playwright/test';

type View = { id: string; name: string; project_id: string | null };
const gate = () => { let open!: () => void; const wait = new Promise<void>((r) => { open = r; }); return { wait, open }; };

test('PM4-012 | 儲存對話框：專案選項可重試；送出期間不能關閉，回應不會落到別的操作上', {
  annotation: [{ type: 'case_id', description: 'PM4-012' }, { type: 'requirement_id', description: 'PM4-R12' },
    { type: 'requirement_id', description: 'PM4-R4' }],
}, async ({ page, request, consoleGuard }, info) => {
  test.setTimeout(240_000);
  consoleGuard.allow(/Failed to load resource: the server responded with a status of 500/, 'the test answers one GET /dashboard with 500 on purpose');
  const label = `PM4-012-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  grant('owner', seeded.projectId);
  const owner = await engineLogin(await pwRequest.newContext(), 'owner');
  const mine = async () => (await owner.ok<{ items: View[] }>('/views')).items.filter((v) => v.name === label);

  let dashboard: 'pass' | 'hold-then-fail' = 'pass';
  const dashboardGate = gate();
  await page.route((url) => url.pathname.endsWith('/api/v1/dashboard'), async (route: Route) => {
    if (dashboard === 'pass') return route.continue();
    await dashboardGate.wait;
    dashboard = 'pass';
    return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'internal', message: 'test: injected failure' }) });
  });
  let holdPost = false;
  let posts = 0;
  const postGate = gate();
  await page.route((url) => url.pathname.endsWith('/api/v1/views'), async (route: Route) => {
    if (route.request().method() !== 'POST') return route.continue();
    posts += 1;
    if (holdPost) await postGate.wait;
    return route.continue();
  });
  try {
    await webLogin(page, 'owner');
    await page.goto(`${engineUrl()}/tasks?state=DRAFT`);
    await expect(page.getByTestId('view-save')).toBeVisible();
    await expect(page.getByTestId('tasks-total').or(page.getByTestId('tasks-empty'))).toBeVisible();

    // 專案選項：讀取中 → 失敗 → 重試
    dashboard = 'hold-then-fail';
    await page.getByTestId('view-save').click();
    await expect(page.getByTestId('view-save-dialog')).toBeVisible();
    await expect(page.getByTestId('view-save-share-loading'), 'an owner sees that the choice is still coming').toBeVisible();
    await expect(page.getByTestId('view-save-share')).toHaveCount(0);
    await page.getByTestId('view-save-name').fill(label);
    await expect(page.getByTestId('view-save-submit'), 'saving for myself does not wait for the projects').toBeEnabled();
    await checkpoint(page, info, '01-share-loading');
    dashboardGate.open();
    await expect(page.getByTestId('view-save-share-failed')).toBeVisible();
    await expect(page.getByTestId('view-save-share-loading')).toHaveCount(0);
    await expect(page.getByTestId('view-save-name'), 'the name typed so far stays').toHaveValue(label);
    await checkpoint(page, info, '02-share-failed');
    await page.getByTestId('view-save-share-retry').click();
    const share = page.getByTestId('view-save-share');
    await expect(share, 'the retry reads the projects again, in place').toBeVisible();
    await expect(share).toHaveValue('');
    expect(await share.locator('option').evaluateAll((els) => els.map((e) => (e as HTMLOptionElement).value))).toContain(seeded.projectId);
    await expect(page.getByTestId('view-save-name')).toHaveValue(label);
    await expect(page.getByTestId('view-save-share-failed')).toHaveCount(0);

    // 送出期間不能關閉
    holdPost = true;
    await page.getByTestId('view-save-name').press('Enter');
    const dialog = page.getByTestId('view-save-dialog');
    await expect(dialog).toHaveAttribute('data-locked', 'true');
    await expect(page.getByTestId('view-save-cancel')).toBeDisabled();
    await expect(page.getByTestId('view-save-submit')).toBeDisabled();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape'); // a second Esc is where a browser may close a dialog on its own
    await expect(dialog, 'Esc does not close a dialog whose request is on its way').toBeVisible();
    await page.mouse.click(5, 5); // the backdrop
    await expect(dialog, 'nor does a click outside').toBeVisible();
    await expect(page.getByTestId('view-save-name')).toHaveValue(label);
    await page.keyboard.press('Enter'); // a second submit is not sent
    await checkpoint(page, info, '03-locked-while-saving');
    expect(posts, 'one request only').toBe(1);
    expect(await mine(), 'nothing stored before the server answered').toHaveLength(0);

    postGate.open();
    await expect(dialog).toHaveCount(0);
    const stored = await mine();
    expect(stored, 'exactly one view').toHaveLength(1);
    expect(posts).toBe(1);
    const saved = page.locator(`[data-testid="view-item"][data-view-id="${stored[0].id}"]`);
    await expect(saved).toHaveAttribute('data-active', 'true');
    expect(new URL(page.url()).searchParams.get('view')).toBe(stored[0].id);
    await expect(saved.getByTestId('view-link'), 'the keyboard goes on from the new view').toBeFocused();
    await checkpoint(page, info, '04-saved');
  } finally {
    dashboardGate.open();
    postGate.open();
    for (const v of await mine()) await owner.call('DELETE', `/views/${v.id}`);
  }
});
