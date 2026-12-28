import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { test, expect } from '@playwright/test';
import { ApiError } from '../../web/src/api';
// @ts-ignore TS6142 web is checked with its own JSX config
import { canTestCredential, archiveDelay, ArchiveView, sharedSettings, Problem, canSendSecret, CredentialPanel, archiveBody, notionError, archiveAction, settingsBody, archiveFailure } from '../../web/src/p2-notion';

test('N7-001 / W6-2,3,4 憑證拒絕原因分開說明，不回顯輸入', () => {
  for (const [code, text] of [['tls_required','HTTPS'], ['validation_failed','金鑰格式'], ['notion_unavailable','無法連線'],
    ['file_credential','伺服器檔案'], ['credential_invalid','無效'], ['master_key_unavailable','主金鑰']]) {
    const result = notionError(new ApiError(409, code, 'private'), 'credential');
    expect(result).toContain(text);
    expect(result).not.toContain('private');
  }
  expect(notionError(new ApiError(403,'forbidden','Password verification failed'))).toContain('密碼');
});

test('N7-005,006 / W6-5 停用沿用原目的地，啟用只送選定項目與版本', () => {
  const saved = { version: 7, enabled: true, destination: 'old', kind: 'database', auto: [], confirmed: ['task'] };
  const draft = { ...saved, destination: 'new', kind: 'page', auto: ['run'] };
  expect(settingsBody(saved, draft)).toEqual({ expected_version: 7, enabled: true, destination: 'new', kind: 'page', auto: ['run'] });
  expect(settingsBody(saved, { ...draft, enabled: false })).toEqual({ expected_version: 7, enabled: false, destination: 'old', kind: 'database', auto: ['run'] });
  expect(settingsBody(saved, { ...draft, destination: null })).toBeNull();
  expect(notionError(new ApiError(409,'version_conflict',''))).toContain('資料已被別人更新');
  expect(notionError(new ApiError(409,'not_shared',''))).toContain('分享');
  const schema = notionError(new ApiError(409,'database_schema','',{ required: { 類型: 'rich_text', 歸檔時間: 'date' } }));
  expect(schema).toMatch(/類型.*rich_text.*歸檔時間.*date/);
});

test('N7-002,004,006 / W6-6~9 未授權、排隊中不能送出，首次與重送顯示對應動作', () => {
  for (const role of ['viewer', null, undefined, 'repo_admin']) expect(archiveAction(role, true, null)).toBeNull();
  expect(archiveAction('operator', false, null)).toBeNull();
  expect(archiveAction('operator', true, null)).toBe('歸檔到 Notion');
  expect(archiveAction('owner', false, null)).toBe('歸檔到 Notion');
  expect(archiveAction('owner', true, 'pending')).toBeNull();
  expect(archiveAction('operator', true, 'failed')).toBe('重送');
  expect(archiveAction('owner', true, 'done')).toBe('更新歸檔');
  expect(archiveFailure('Notion request failed (429)')).toContain('頻繁');
  expect(archiveFailure('Share the destination with the Notion integration and grant edit access')).toContain('分享');
});

test('N7-003 / W6-8 疑似秘密只顯示規則與行號', () => {
  const result = notionError(new ApiError(422,'secret_detected','private',{ rule: 'credential', line: 17, value: 'private' }));
  expect(result).toContain('不能歸檔');
  expect(result).toContain('credential');
  expect(result).toContain('第 17 行');
  expect(result).not.toContain('private');
});

test('N7-001 / W6-1~4 檔案來源只能測試，畫面輸入不回填', () => {
  const panel = (source: string) => renderToStaticMarkup(createElement(CredentialPanel, { secure: true, initial: {
    source, fake: true, status: 'configured', last4: 'hidden1234', configured_by: 'admin', configured_at: null,
  } }));
  const file = panel('file');
  expect(file).toContain('測試用假 Notion');
  expect(file).toContain('伺服器檔案');
  expect(file).toContain('測試連線');
  expect(file).not.toContain('<input');
  expect(file).not.toContain('notion-remove');
  const db = panel('database');
  expect(db).toContain('1234');
  expect(db).not.toContain('hidden');
  expect(db).toContain('admin');
  expect(db.match(/type="password"/g)).toHaveLength(2);
  expect(db.match(/autocomplete="off"/gi)).toHaveLength(2);
  expect(db).not.toContain('value=');
});

test('N7-006 / W6-8 owner 回傳預覽摘要，operator 僅可送出已授權類型', () => {
  expect(archiveBody('owner', false, 'digest1')).toEqual({ confirm: 'digest1' });
  expect(archiveBody('operator', true, 'digest2')).toEqual({});
  expect(archiveBody('operator', false, 'digest2')).toBeNull();
  expect(archiveBody('viewer', true, 'digest2')).toBeNull();
});

test('N7-001 / W6-9 AD 管理員可測試但不能用本機密碼更換或移除', () => {
  const html = renderToStaticMarkup(createElement(CredentialPanel, { secure: true, local: false, initial: {
    source: 'database', status: 'configured', last4: '1234',
  } }));
  expect(html).toContain('本機帳號');
  expect(html).toContain('測試連線');
  expect(html).not.toContain('notion-password');
  expect(html).not.toContain('notion-remove');
});

test('FIX-W6 M1 同源 HTTPS 或本機才可設定與移除', () => {
  expect(canSendSecret('https:', 'intranet')).toBe(true);
  for (const host of ['localhost', '127.0.0.1', '[::1]']) expect(canSendSecret('http:', host)).toBe(true);
  for (const host of ['intranet', 'localhost.example', '127.0.0.10', '']) expect(canSendSecret('http:', host)).toBe(false);
  const html = renderToStaticMarkup(createElement(CredentialPanel, { secure: false, initial: {
    source: 'database', status: 'configured', last4: '1234',
  } }));
  expect(html).toContain('這個網址不是 HTTPS，不能在這裡輸入金鑰');
  expect(html).not.toMatch(/<form|<input|notion-remove/);
});

const problem = (error: ApiError, context?: string) => renderToStaticMarkup(createElement(Problem, { error, context }));
test('FIX-W6 m1 文件 404 只顯示對應說明', () => {
  const missing = new ApiError(404, 'not_found', '');
  expect(problem(missing, 'task')).toContain('只有已完成');
  expect(problem(missing, 'run')).toContain('執行 ID');
  for (const kind of ['task','run']) expect(problem(missing, kind)).not.toContain('權限');
  expect(problem(missing, 'spec')).toContain('權限');
});

test('FIX-W6 m6 設定與文件拒絕訊息分流', () => {
  const invalid = new ApiError(400, 'validation_failed', '');
  for (const context of ['settings', 'spec']) expect(problem(invalid, context)).not.toContain('金鑰');
  expect(problem(invalid, 'credential')).toContain('金鑰格式');
  const html = problem(new ApiError(422, 'secret_detected', 'private', { rule: 'scan', line: 3 }), 'settings');
  expect(html).toMatch(/設定.*scan.*第 3 行/);
  expect(html).not.toMatch(/文件|private/);
});

test('FIX-W6 m7 T1 403 顯示密碼、本機、TLS 或權限說明', () => {
  for (const [message, text] of [['Password verification failed','密碼錯誤'], ['這個動作需要本機帳號','本機帳號'], ['repo_admin required','專案的權限']])
    expect(problem(new ApiError(403,'forbidden',message), 'credential')).toContain(text);
  expect(problem(new ApiError(403,'tls_required',''), 'credential')).toContain('HTTPS');
});

test('FIX-W6 m8 操作時登入過期', () => {
  expect(problem(new ApiError(401,'unauthenticated',''))).toContain('登入已逾時，請重新登入');
});

test('FIX-W6 m2 歸檔錯誤對照與連線失敗', () => {
  for (const [reason, text] of [['Notion request failed (-1)','無法連線'], ['Notion request failed (0)','無法連線'],
    ['Notion request failed (503)','503'], ['Notion credential','無效'], ['Notion rejected','拒絕'],
    ['Document changed','重新預覽'], ['Refused export','秘密'], ['delivery disabled','停用'], ['credential changed','已變更']])
    expect(archiveFailure(reason)).toContain(text);
  for (const [code, text] of [['not_configured','管理員'], ['credential_changed','已變更'], ['disabled','尚未啟用'],
    ['preview_required','重新預覽'], ['adr_directory_unavailable','ADR']])
    expect(notionError(new ApiError(409, code, ''))).toContain(text);
});

test('FIX-W6 m9 CSS 選擇器限定於 Notion 元件', () => {
  const css = readFileSync('web/src/p2-notion.css', 'utf8');
  for (const [, selectors] of css.matchAll(/([^{}]+)\{/g))
    for (const selector of selectors.split(',')) expect(selector.trim()).toMatch(/^(dialog)?\.notion(-doc)?(?=[\s[:]|$)/);
});

const emptySettings = { enabled: false, version: 0, destination: null, kind: null, auto: [], confirmed: [] };

test('FIX-W6 m3 只對排隊中的項目每五秒重讀，同專案共用讀取', async () => {
  expect(archiveDelay('pending')).toBe(5000);
  for (const state of [null, 'done', 'failed']) expect(archiveDelay(state)).toBeGreaterThan(5000);
  let calls = 0;
  const load = async () => ({ ...emptySettings, version: ++calls });
  const results = await Promise.all([sharedSettings('a', load), sharedSettings('a', load), sharedSettings('b', load)]);
  expect(results.map(item => item.version)).toEqual([1,1,2]);
  expect((await sharedSettings('a', load)).version).toBe(3);
});

test('FIX-W6 m3 m4 T1 未啟用或無設定不顯示，暫時錯誤保留舊資料', () => {
  const render = (enabled?: boolean, error?: ApiError) => renderToStaticMarkup(createElement(ArchiveView, {
    settings: enabled === undefined ? undefined : { ...emptySettings, enabled, version: 1 }, error, role: 'owner', refresh: () => {}, kind: 'spec', docId: 'id', path: '/test',
  }));
  const failure = new ApiError(502, 'unavailable', '');
  expect(render(false)).toBe('');
  expect(render(undefined, failure)).toBe('');
  expect(render(false, failure)).toBe('');
  expect(render(true, failure)).toContain('載入歸檔狀態');
});

test('FIX-W6 m5 T1 移除過程改為檔案來源仍可測試連線', () => {
  expect(canTestCredential('file', true)).toBe(true);
  expect(canTestCredential('database', true)).toBe(false);
  expect(canTestCredential('database', false)).toBe(true);
  expect(canTestCredential('none', false)).toBe(false);
});
