import { expect, test } from '@playwright/test';
import { ApiError } from '../../web/src/api';
import { canArchiveTask, paletteMounted, shellMode } from '../../web/src/shell';

// Review P2-RW4 #1: nothing of the signed-in app is shown before the Engine said who this is, and a person who must change
// their password gets that form alone (no menu, no sync status, no command menu).
test('FIX-W4 #1 外框：/me 還沒回應時不顯示任何登入後內容', () => {
  expect(shellMode({})).toBe('loading');
});

test('FIX-W4 #1 外框：/me 讀取失敗時顯示錯誤與重試，不掛載頁面', () => {
  expect(shellMode({ error: new ApiError(500, 'internal', '') })).toBe('failed');
  expect(shellMode({ error: new ApiError(0, 'offline', '') })).toBe('failed');
});

test('FIX-W4 #1 外框：必須改密碼時只有改密碼表單', () => {
  expect(shellMode({ data: { username: 'a', roles: [], must_change_password: true } })).toBe('password');
  // a later failed refresh does not let the person past the form
  expect(shellMode({ data: { username: 'a', roles: ['user_admin'], must_change_password: true }, error: new ApiError(500, 'internal', '') })).toBe('password');
});

test('FIX-W4 #1 外框：一般登入者看到完整外框', () => {
  expect(shellMode({ data: { username: 'a', roles: [] } })).toBe('ready');
  expect(shellMode({ data: { username: 'a', roles: [], must_change_password: false }, error: new ApiError(0, 'offline', '') })).toBe('ready');
});

// Review P2-RW6 m1: the Engine archives a task only once it is done; the button is not offered before that.
test('FIX-W6 m1 任務頁：只有已完成的任務有「歸檔到 Notion」', () => {
  expect(canArchiveTask('DONE')).toBe(true);
  for (const state of ['READY', 'IN_PROGRESS', 'IN_REVIEW', 'VALIDATING', 'BLOCKED', 'NEEDS_ATTENTION', 'CANCELLED', 'FAILED', ''])
    expect(canArchiveTask(state), state).toBe(false);
});

// PM8-001/002/010: Ctrl+K pressed right after the page opens must not be lost while /me is still on its way; the command
// menu is absent only where the review asked for it (password change) and when the identity could not be read.
test('外框：指令選單在載入中就接受快捷鍵，改密碼與身分讀取失敗時沒有', () => {
  expect((['loading', 'ready', 'password', 'failed'] as const).map(paletteMounted)).toEqual([true, true, false, false]);
});
