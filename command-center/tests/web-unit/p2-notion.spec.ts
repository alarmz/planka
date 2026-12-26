import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { test, expect } from '@playwright/test';
import { ApiError } from '../../web/src/api';
// @ts-ignore TS6142 web is checked with its own JSX config
import { CredentialPanel, archiveBody, notionError, archiveAction, settingsBody, archiveFailure } from '../../web/src/p2-notion';

test('N7-001 / W6-2,3,4 憑證拒絕原因分開說明，不回顯輸入', () => {
  for (const [code, text] of [['tls_required','HTTPS'], ['validation_failed','金鑰格式'], ['notion_unavailable','無法連線'],
    ['file_credential','伺服器檔案'], ['credential_invalid','無效'], ['master_key_unavailable','主金鑰']]) {
    const result = notionError(new ApiError(409, code, 'private'));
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

test('N7-002,004,006 / W6-6~9 未授權、排隊中不能送出，首次與重送均可預覽', () => {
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
  const panel = (source: string) => renderToStaticMarkup(createElement(CredentialPanel, { initial: {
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
  const html = renderToStaticMarkup(createElement(CredentialPanel, { local: false, initial: {
    source: 'database', status: 'configured', last4: '1234',
  } }));
  expect(html).toContain('本機帳號');
  expect(html).toContain('測試連線');
  expect(html).not.toContain('notion-password');
  expect(html).not.toContain('notion-remove');
});
