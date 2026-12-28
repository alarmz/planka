// W4 (ADR-0023, ADR-0026 §2.2): the parts of web/src/login.tsx and web/src/p2-auth.tsx that need no browser and no Engine.
// Pure functions are called directly; components are rendered to static markup (react-dom/server). The full flows are
// tests/e2e/ui/D7-*.spec.ts (run by the integrator). W4-N = item N of docs/dev/tickets/p2/W4.md.
// Every directory name here is a placeholder (ldap.example.invalid, dc=example,dc=invalid): no real host, DN or account.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiError } from '../../web/src/api';
// The root tsconfig has no `jsx` option, so it cannot read a .tsx module (TS6142); web/src is type-checked by `npx tsc -p web`.
// @ts-ignore TS6142
import { changePassword, changePasswordErrorText, gateMode, gateShowsForm, Login, loginErrorText, LogoutButton, NoAccessHint, noAccessLines, PasswordGate, passwordProblem, PASSWORD_MAX, PASSWORD_MIN, rereadAccount, safeNext, signOut, takeCredentials } from '../../web/src/login';
// @ts-ignore TS6142
import * as authPage from '../../web/src/p2-auth';
// @ts-ignore TS6142
import { AuthSettingsView, bindPasswordInfo, certInfo, detailText, ProbeForm, probeErrorText, probeNameProblem, ProbeResultView, probeRows, SETTINGS_START, settingsStep, showsProbe } from '../../web/src/p2-auth';

type Me = { id?: string; username: string; roles: string[]; version?: number; display_name?: string | null; auth_source?: string;
  must_change_password?: boolean };
const err = (status: number, code: string, message = '') => new ApiError(status, code, message);
const html = (type: unknown, props: Record<string, unknown> = {}, ...children: unknown[]) =>
  renderToStaticMarkup(createElement(type as never, props as never, ...(children as never[])));
const local: Me = { id: 'u1', username: 'alice', roles: [], version: 3, auth_source: 'local', must_change_password: false };
const adUser: Me = { ...local, username: 'bob', auth_source: 'ad' };
const HOST = 'ldap.example.invalid';
const NOW = Date.parse('2026-12-26T00:00:00Z');
const DAY = 86_400_000;
const ASTRAL = '\u{1F600}';   // one code point, two UTF-16 units: Python's len() counts 1, JS .length counts 2

type Answer = unknown | ApiError;
/** A stand-in for web/src/api.ts `api`: answers in order per "METHOD path", records what was asked. An ApiError is thrown. */
function fakeApi(answers: Record<string, Answer[]>) {
  const calls: { key: string; body: Record<string, unknown> | null }[] = [];
  const call = async (p: string, init?: { method?: string; body?: unknown }) => {
    const key = `${init?.method ?? 'GET'} ${p}`;
    calls.push({ key, body: typeof init?.body === 'string' ? JSON.parse(init.body) : null });
    const queue = answers[key];
    if (!queue || queue.length === 0) throw new Error(`unexpected request ${key}`);
    const next = queue.shift();
    if (next instanceof ApiError) throw next;
    return next;
  };
  return { call, calls, keys: () => calls.map((c) => c.key) };
}
const mustChange: Me = { ...local, must_change_password: true };
const PW = { current: 'old-password-1', next: 'correct-horse-battery' };

// ---------------------------------------------------------------- W4-1 登入頁訊息
test('W4-1 登入錯誤對照：401、429、503 ad_unavailable、連不上', () => {
  expect(loginErrorText(err(401, 'unauthenticated'))).toBe('帳號或密碼錯誤。');
  expect(loginErrorText(err(429, 'rate_limited'))).toBe('嘗試次數過多，請稍後再試。');
  expect(loginErrorText(err(503, 'ad_unavailable'))).toBe('公司帳號（AD）目前無法連線，請稍後再試；本機帳號不受影響。');
  expect(loginErrorText(err(0, 'offline'))).toBe('無法連線到伺服器。');
});

test('W4-1 401 的文字不看伺服器訊息：本機、AD、帳號不存在都是同一句', () => {
  const texts = ['invalid username or password', 'no such user', 'AD rejected', ''].map((m) => loginErrorText(err(401, 'unauthenticated', m)));
  expect(new Set(texts).size).toBe(1);
  expect(loginErrorText(err(401, 'anything-else')), 'whatever the code').toBe('帳號或密碼錯誤。');
  // 400（欄位太長）沿用原本的行為：和密碼錯誤同一句，不透露帳號格式的規則
  expect(loginErrorText(err(400, 'validation_failed', 'field too long'))).toBe('帳號或密碼錯誤。');
});

test('W4-1 其他失敗不說成密碼錯誤，也不說成 AD 的問題', () => {
  for (const e of [err(500, 'internal'), err(502, 'invalid_json'), err(503, 'not_ready')]) {
    const text = loginErrorText(e);
    expect(text).toBe('登入暫時失敗，請稍後再試。');
    expect(text).not.toContain('AD');
  }
});

test('W4-1 登入頁：testid 與欄位不變；說明同時適用本機與公司帳號，不假設 AD 已啟用', () => {
  const out = html(Login);
  expect(out).toContain('data-testid="login-form"');
  expect(out).toContain('name="username"');
  expect(out).toMatch(/name="password"[^>]*type="password"|type="password"[^>]*name="password"/);
  expect(out).toContain('本機帳號');
  expect(out).toContain('公司帳號（AD）');
  expect(out, 'AD may be off: the text is conditional').toContain('若管理員已啟用');
  expect(out).toContain('與 Planka 帳號分開');
  expect(out, 'no error before the first attempt').not.toContain('role="alert"');
  // FIX-W4-2（整合者補充）：登入頁的密碼欄維持 current-password，密碼管理器才能運作
  expect(out).toMatch(/autocomplete="current-password"/i);
  // RW4 補查：兩個欄位與按鈕各有自己的 data-testid
  for (const id of ['login-username', 'login-password', 'login-submit']) expect(out, id).toContain(`data-testid="${id}"`);
});

test('FIX-W4-2 登入：先組好要送的內容，密碼欄在送出前就清空；帳號欄保留', () => {
  const username = { value: 'alice' };
  const password = { value: 'one-time-value-1' };
  const body = takeCredentials(username, password);
  expect(password.value === '', 'the password left the page before any request is made').toBe(true);
  expect(username.value).toBe('alice');
  expect(Object.keys(body).sort()).toEqual(['password', 'username']);
  expect(body.username).toBe('alice');
  expect(body.password === 'one-time-value-1', 'what was typed is what is sent').toBe(true);
});

test('FIX-W4-11 登入：來源被拒（403 cross_origin）不說成帳號或密碼錯誤', () => {
  const text = loginErrorText(err(403, 'cross_origin', 'cross-origin write refused'));
  expect(text).toContain('網站來源');
  expect(text).toContain('CC_PUBLIC_URL');
  expect(text).not.toContain('帳號或密碼錯誤');
  expect(loginErrorText(err(403, 'forbidden')), 'any other 403 keeps the one sentence').toBe('帳號或密碼錯誤。');
});

// ---------------------------------------------------------------- W4-2 登入後的落點
test('W4-2 next：只接受站內路徑，其他一律回 /projects', () => {
  expect(safeNext('/projects/abc/graph')).toBe('/projects/abc/graph');
  expect(safeNext('/tasks?state=RUNNING')).toBe('/tasks?state=RUNNING');
  expect(safeNext(null)).toBe('/projects');
  expect(safeNext('')).toBe('/projects');
  expect(safeNext('https://evil.example.invalid/')).toBe('/projects');
  expect(safeNext('//evil.example.invalid/')).toBe('/projects');
  expect(safeNext('projects')).toBe('/projects');
  expect(safeNext('javascript:alert(1)')).toBe('/projects');
});

test('W4-2 next 的檢查沒有放寬：瀏覽器會當成 // 的寫法也擋', () => {
  // A browser reads `\` as `/` and drops tab / newline inside a URL, so these all become //host.
  for (const bad of ['/\\evil.example.invalid', '/\t/evil.example.invalid', '/\n/evil.example.invalid', '/\r/evil.example.invalid', '\\/evil.example.invalid',
    '/a\\..\\..//evil.example.invalid']) expect(safeNext(bad), JSON.stringify(bad)).toBe('/projects');
});

// ---------------------------------------------------------------- W4-3 強制改密碼
test('W4-3 表單檢查：必填、長度、與目前相同、兩次不一致', () => {
  const ok = 'correct-horse-battery';
  expect(PASSWORD_MIN).toBe(12);
  expect(PASSWORD_MAX).toBe(256);
  expect(passwordProblem({ current: '', next: ok, confirm: ok })).toBe('請輸入目前的密碼。');
  expect(passwordProblem({ current: 'old-password-1', next: 'short', confirm: 'short' })).toBe('新密碼太短：至少要 12 個字元。');
  expect(passwordProblem({ current: 'old-password-1', next: 'x'.repeat(257), confirm: 'x'.repeat(257) })).toBe('新密碼太長：最多 256 個字元。');
  expect(passwordProblem({ current: ok, next: ok, confirm: ok })).toBe('新密碼不可與目前的密碼相同。');
  expect(passwordProblem({ current: 'old-password-1', next: ok, confirm: `${ok}x` })).toBe('兩次輸入的新密碼不一致。');
  expect(passwordProblem({ current: 'old-password-1', next: ok, confirm: ok })).toBeNull();
  expect(passwordProblem({ current: 'old-password-1', next: 'x'.repeat(12), confirm: 'x'.repeat(12) }), 'exactly 12').toBeNull();
  expect(passwordProblem({ current: 'old-password-1', next: 'x'.repeat(256), confirm: 'x'.repeat(256) }), 'exactly 256').toBeNull();
});

test('FIX-W4-8 長度按碼點算，和 Engine（Python len）一致', () => {
  const p = (next: string) => passwordProblem({ current: 'old-password-1', next, confirm: next });
  expect(ASTRAL.length, 'the sample really is two UTF-16 units').toBe(2);
  expect(p(ASTRAL.repeat(6)), '6 code points (12 UTF-16 units): the Engine refuses it').toBe('新密碼太短：至少要 12 個字元。');
  expect(p(ASTRAL.repeat(11))).toBe('新密碼太短：至少要 12 個字元。');
  expect(p(ASTRAL.repeat(12)), 'exactly 12 code points').toBeNull();
  expect(p(ASTRAL.repeat(256)), '256 code points (512 units): the Engine accepts it').toBeNull();
  expect(p(ASTRAL.repeat(257))).toBe('新密碼太長：最多 256 個字元。');
  expect(probeNameProblem(ASTRAL.repeat(128)), 'a 128 code point account name is valid').toBeNull();
  expect(probeNameProblem(ASTRAL.repeat(129))).toBe('帳號名稱最多 128 個字元。');
  // 輸入框不可以提早截斷：maxLength 按 UTF-16 單位算
  expect(html(PasswordGate, { me: mustChange }, null)).not.toMatch(/maxlength|minlength/i);
  expect(html(ProbeForm, {})).not.toMatch(/maxlength/i);
});

test('W4-3 改密碼錯誤對照：目前密碼錯、太弱、與舊密碼相同、409 版本過期', () => {
  expect(changePasswordErrorText(err(403, 'forbidden', 'current password incorrect'))).toBe('目前的密碼不正確。');
  expect(changePasswordErrorText(err(400, 'validation_failed', 'password must have 12 to 256 characters')))
    .toBe('新密碼不符合規則：長度要 12 到 256 個字元。');
  expect(changePasswordErrorText(err(400, 'validation_failed', 'choose a different password'))).toBe('新密碼不可與目前的密碼相同。');
  expect(changePasswordErrorText(err(409, 'version_conflict'))).toBe('帳號資料已被別人更新，已重新讀取。請再輸入一次。');
});

test('W4-3 改密碼錯誤對照：其他情況也是看得懂的中文，不直接顯示伺服器訊息', () => {
  expect(changePasswordErrorText(err(400, 'validation_failed', 'something new')), 'an unknown 400 names both rules')
    .toBe('新密碼不符合規則：長度要 12 到 256 個字元，而且不可與目前的密碼相同。');
  expect(changePasswordErrorText(err(409, 'external_account'))).toBe('公司帳號（AD）的密碼不能在這裡修改，請用公司的方式變更。');
  expect(changePasswordErrorText(err(401, 'unauthenticated'))).toBe('登入已過期，請重新登入。');
  expect(changePasswordErrorText(err(429, 'rate_limited'))).toBe('嘗試次數過多，請稍後再試。');
  // FIX-W4-6：沒收到回應不等於沒有變更
  expect(changePasswordErrorText(err(0, 'offline'))).toBe('沒有收到伺服器的回應，無法確認密碼是否已變更。');
  expect(changePasswordErrorText(err(0, 'offline'))).not.toContain('沒有變更');
  // FIX-W4-11：來源被拒不是「目前的密碼不正確」
  expect(changePasswordErrorText(err(403, 'cross_origin'))).toContain('網站來源');
  expect(changePasswordErrorText(err(403, 'cross_origin'))).not.toContain('目前的密碼不正確');
  expect(changePasswordErrorText(err(500, 'internal', 'Traceback secret'))).toBe('變更密碼失敗（internal），請稍後再試。');
});

test('W4-3 什麼時候只顯示改密碼表單', () => {
  expect(gateShowsForm({ ...local, must_change_password: true })).toBe(true);
  expect(gateShowsForm(local)).toBe(false);
  expect(gateShowsForm({ username: 'old-engine', roles: [] }), 'an Engine without the field').toBe(false);
  expect(gateShowsForm(null), 'no account read: not the form (and, see gateMode, not the page either)').toBe(false);
});

test('FIX-W4-1 gateMode：沒讀到帳號資料時既不是表單也不放行', () => {
  expect(gateMode(mustChange)).toBe('form');
  expect(gateMode(local)).toBe('open');
  expect(gateMode({ username: 'old-engine', roles: [] })).toBe('open');
  expect(gateMode(null), 'GET /me failed: the page is not mounted').toBe('unknown');
  expect(gateMode(undefined)).toBe('unknown');
});

test('W4-3 PasswordGate：必須改密碼時只有表單，頁面內容不渲染', () => {
  const page = createElement('div', { 'data-testid': 'secret-page' }, '專案清單');
  const gated = html(PasswordGate, { me: { ...local, must_change_password: true } }, page);
  expect(gated).toContain('data-testid="password-gate"');
  expect(gated).not.toContain('secret-page');
  expect(gated).not.toContain('專案清單');
  for (const id of ['password-current', 'password-new', 'password-confirm', 'password-submit', 'password-logout']) expect(gated, id).toContain(`data-testid="${id}"`);
  expect(gated.match(/type="password"/g), 'three password inputs').toHaveLength(3);
  expect(gated, 'nothing is typed as plain text').not.toContain('type="text"');
  // react-dom/server writes the attribute as `autoComplete`; HTML attribute names are case-insensitive
  // FIX-W4-2：目前密碼（一次性密碼）用 off，新密碼用 new-password
  expect(gated).not.toMatch(/autocomplete="current-password"/i);
  expect(gated).toMatch(/data-testid="password-current"[^>]*autocomplete="off"|autocomplete="off"[^>]*data-testid="password-current"/i);
  expect(gated.match(/autocomplete="off"/gi)).toHaveLength(1);
  expect(gated.match(/autocomplete="new-password"/gi)).toHaveLength(2);
  // FIX-W4-1（整合者補充）：這種用法下沒有外框，表單自成一頁：自己有產品名稱、標題與登出
  expect(gated).toMatch(/<h1[^>]*>Command Center<\/h1>/);
  expect(gated).toContain('請先變更密碼');
  // FIX-W4-7：檢查與訊息由表單自己做（中文），不交給瀏覽器的原生提示
  expect(gated).toMatch(/<form[^>]*novalidate/i);
  expect(gated).toContain('至少 12 個字元');
  expect(gated).toContain('登出');
  expect(gated, 'the account being changed is named').toContain('alice');

  const open = html(PasswordGate, { me: local }, page);
  expect(open).toContain('secret-page');
  expect(open).not.toContain('password-gate');
  // FIX-W4-1：GET /me 失敗（me = null）時不掛載頁面，顯示錯誤、重試與登出
  const unknown = html(PasswordGate, { me: null }, page);
  expect(unknown, 'the page is not mounted without knowing who is signed in').not.toContain('secret-page');
  expect(unknown).toContain('data-testid="gate-unknown"');
  expect(unknown).toContain('role="alert"');
  expect(unknown).toContain('data-testid="gate-retry"');
  expect(unknown).toContain('data-testid="gate-logout"');
  expect(unknown).not.toContain('password-form');
});

test('FIX-W4-3 登出按鈕（兩個入口共用）：預設 testid、沒有錯誤時不顯示警告', () => {
  const out = html(LogoutButton, {});
  expect(out).toContain('data-testid="logout"');
  expect(out).toContain('登出');
  expect(out).not.toContain('role="alert"');
  expect(html(LogoutButton, { testid: 'password-logout' })).toContain('data-testid="password-logout"');
});

test('FIX-W4-3 登出：確認成功或工作階段已失效才算登出；否則留在原頁並告警', async () => {
  const ok = fakeApi({ 'POST /auth/logout': [{ ok: true }] });
  expect(await signOut(ok.call)).toEqual({ out: true });
  expect(ok.keys(), 'a confirmed logout asks nothing else').toEqual(['POST /auth/logout']);

  expect(await signOut(fakeApi({ 'POST /auth/logout': [err(401, 'unauthenticated')] }).call), 'the session is already gone').toEqual({ out: true });

  // 請求沒送達，而且工作階段仍然有效
  const lost = fakeApi({ 'POST /auth/logout': [err(0, 'offline')], 'GET /me': [mustChange] });
  const failed = await signOut(lost.call);
  expect(failed.out, 'the session still answers: this is not a logout').toBe(false);
  expect((failed as { message: string }).message).toContain('登出沒有成功');
  expect((failed as { message: string }).message).toContain('再按一次');
  expect(lost.keys()).toEqual(['POST /auth/logout', 'GET /me']);

  // 無法確認（/me 也沒有回應）→ 一樣不算登出
  expect((await signOut(fakeApi({ 'POST /auth/logout': [err(500, 'internal')], 'GET /me': [err(0, 'offline')] }).call)).out).toBe(false);
  // 回應遺失但伺服器其實已經登出
  expect(await signOut(fakeApi({ 'POST /auth/logout': [err(0, 'offline')], 'GET /me': [err(401, 'unauthenticated')] }).call)).toEqual({ out: true });
  // 來源被拒：講明原因
  const origin = await signOut(fakeApi({ 'POST /auth/logout': [err(403, 'cross_origin')], 'GET /me': [local] }).call);
  expect(origin.out).toBe(false);
  expect((origin as { message: string }).message).toContain('網站來源');
});

test('FIX-W4-4 改密碼：成功、目前密碼錯、登入過期', async () => {
  const ok = fakeApi({ 'POST /auth/change-password': [{ version: 4, must_change_password: false }] });
  expect(await changePassword(ok.call, 3, PW)).toEqual({ kind: 'done' });
  expect(Object.keys(ok.calls[0].body ?? {}).sort()).toEqual(['current_password', 'expected_version', 'new_password']);
  expect(ok.calls[0].body?.expected_version).toBe(3);
  expect(ok.calls[0].body?.current_password === PW.current && ok.calls[0].body?.new_password === PW.next, 'both passwords are sent as typed').toBe(true);

  const wrong = fakeApi({ 'POST /auth/change-password': [err(403, 'forbidden', 'current password incorrect')] });
  expect(await changePassword(wrong.call, 3, PW)).toEqual({ kind: 'retry', version: 3, message: '目前的密碼不正確。' });
  expect(wrong.keys(), 'a refused password needs no re-read').toEqual(['POST /auth/change-password']);

  expect(await changePassword(fakeApi({ 'POST /auth/change-password': [err(401, 'unauthenticated')] }).call, 3, PW)).toEqual({ kind: 'login' });
  expect(await changePassword(fakeApi({ 'POST /auth/change-password': [err(409, 'external_account')] }).call, 3, PW), 'no re-read for an AD account')
    .toEqual({ kind: 'retry', version: 3, message: '公司帳號（AD）的密碼不能在這裡修改，請用公司的方式變更。' });
});

test('FIX-W4-4 409 版本過期：重新讀取成功才拿到新版本；重讀失敗不宣稱已重新讀取、舊版本作廢', async () => {
  const conflict = () => err(409, 'version_conflict', 'user changed; refresh and retry');
  // 重讀成功：下一次送出用新版本
  const reread = fakeApi({ 'POST /auth/change-password': [conflict()], 'GET /me': [{ ...mustChange, version: 7 }] });
  expect(await changePassword(reread.call, 3, PW)).toEqual({ kind: 'retry', version: 7, message: '帳號資料已被別人更新，已重新讀取。請再輸入一次。' });
  expect(reread.keys()).toEqual(['POST /auth/change-password', 'GET /me']);

  // 重讀失敗（500、斷線）：沒有可用的版本，只能先重新讀取
  for (const failure of [err(500, 'internal'), err(0, 'offline')]) {
    const step = await changePassword(fakeApi({ 'POST /auth/change-password': [conflict()], 'GET /me': [failure] }).call, 3, PW);
    expect(step.kind, 'the stale version is not offered again').toBe('reread');
    expect(step).not.toHaveProperty('version');
    const message = (step as { message: string }).message;
    expect(message).toContain('重新讀取失敗');
    expect(message, 'does not claim the account was read again').not.toContain('已重新讀取');
    expect((step as { why: string }).why).toBe('conflict');
  }
  // 重讀時發現已經不用改（別的視窗改好了）→ 直接放行；登入過期 → 去登入
  expect(await changePassword(fakeApi({ 'POST /auth/change-password': [conflict()], 'GET /me': [local] }).call, 3, PW)).toEqual({ kind: 'done' });
  expect(await changePassword(fakeApi({ 'POST /auth/change-password': [conflict()], 'GET /me': [err(401, 'unauthenticated')] }).call, 3, PW)).toEqual({ kind: 'login' });

  // 「重新讀取」按鈕：失敗維持原狀；成功才回到可送出的狀態
  expect((await rereadAccount(fakeApi({ 'GET /me': [err(502, 'invalid_json')] }).call, 'conflict')).kind).toBe('reread');
  expect(await rereadAccount(fakeApi({ 'GET /me': [{ ...mustChange, version: 8 }] }).call, 'conflict'))
    .toEqual({ kind: 'retry', version: 8, message: '帳號資料已被別人更新，已重新讀取。請再輸入一次。' });
  // 讀到的資料沒有版本 → 仍然不能送
  expect((await rereadAccount(fakeApi({ 'GET /me': [{ username: 'alice', roles: [], must_change_password: true }] }).call, 'conflict')).kind).toBe('reread');
});

test('FIX-W4-6 改密碼的回應遺失：不說「沒有變更」，重讀 /me 判斷', async () => {
  const lost = () => err(0, 'offline');
  // 伺服器其實已經改了：重讀後直接放行
  const committed = fakeApi({ 'POST /auth/change-password': [lost()], 'GET /me': [{ ...local, version: 4 }] });
  expect(await changePassword(committed.call, 3, PW)).toEqual({ kind: 'done' });
  expect(committed.keys()).toEqual(['POST /auth/change-password', 'GET /me']);

  // 伺服器沒收到：/me 說仍須變更，這時才可以說沒有變更
  const not = await changePassword(fakeApi({ 'POST /auth/change-password': [lost()], 'GET /me': [mustChange] }).call, 3, PW);
  expect(not).toEqual({ kind: 'retry', version: 3, message: '已向伺服器確認：密碼沒有變更。請再輸入一次。' });

  // 還連不上：結果未確認，不能再送，只能重新確認
  const unknown = await changePassword(fakeApi({ 'POST /auth/change-password': [lost()], 'GET /me': [lost()] }).call, 3, PW);
  expect(unknown.kind).toBe('reread');
  expect((unknown as { why: string }).why).toBe('unconfirmed');
  expect((unknown as { message: string }).message).toContain('無法確認密碼是否已變更');
  expect((unknown as { message: string }).message, 'never asserts the old password still works').not.toContain('密碼沒有變更');
  // 之後按「重新確認」
  expect(await rereadAccount(fakeApi({ 'GET /me': [local] }).call, 'unconfirmed')).toEqual({ kind: 'done' });
  expect(await rereadAccount(fakeApi({ 'GET /me': [err(401, 'unauthenticated')] }).call, 'unconfirmed')).toEqual({ kind: 'login' });
  expect((await rereadAccount(fakeApi({ 'GET /me': [lost()] }).call, 'unconfirmed')).kind).toBe('reread');
});

// ---------------------------------------------------------------- W4-4 沒有任何專案權限的提示
test('W4-4 NoAccessHint：本機帳號一句；AD 帳號多一句「你的公司帳號已可登入」', () => {
  expect(noAccessLines(local)).toEqual(['帳號已建立，但還沒有任何專案的權限，請聯絡管理員。']);
  expect(noAccessLines(adUser)).toEqual(['你的公司帳號已可登入。', '帳號已建立，但還沒有任何專案的權限，請聯絡管理員。']);
  expect(noAccessLines(null)).toEqual([]);
  const out = html(NoAccessHint, { me: adUser });
  expect(out).toContain('data-testid="no-access-hint"');
  expect(out).toContain('data-auth-source="ad"');
  expect(out).toContain('你的公司帳號已可登入。');
  expect(out).toContain('請聯絡管理員');
  expect(html(NoAccessHint, { me: local })).not.toContain('公司帳號');
  expect(html(NoAccessHint, { me: null }), 'nothing before /me answers').toBe('');
});

// ---------------------------------------------------------------- W4-5 登入設定頁
test('W4-5 密碼檔狀態：已設定／缺少／權限不對，後兩者有處理方式', () => {
  expect(bindPasswordInfo('present')).toEqual({ label: '已設定', ok: true, remedy: null });
  const missing = bindPasswordInfo('missing');
  expect(missing.label).toBe('缺少');
  expect(missing.ok).toBe(false);
  expect(missing.remedy).toContain('$CC_SECRETS_DIR/ad/bind_password');
  expect(missing.remedy, 'an empty file is also "missing"').toContain('空白');
  // FIX-W4-9：缺檔的處理方式自己就寫出安全的權限，不指向不存在的「下一項」
  expect(missing.remedy).toContain('chmod 640');
  expect(missing.remedy).toContain('其他使用者');
  expect(missing.remedy).not.toContain('下一項');
  const bad = bindPasswordInfo('bad_mode');
  expect(bad.label).toBe('權限不對');
  expect(bad.ok).toBe(false);
  expect(bad.remedy).toContain('chmod');
  expect(bad.remedy).toContain('其他使用者');
  const odd = bindPasswordInfo('surprise');
  expect(odd.ok).toBe(false);
  expect(odd.label).toBe('未知（surprise）');
});

test('W4-5 憑證到期日：正常、快到期、已過期、取不到', () => {
  expect(certInfo(new Date(NOW + 271 * DAY).toISOString(), NOW)).toMatchObject({ level: 'ok', days: 271, note: '還有 271 天' });
  expect(certInfo(new Date(NOW + 30 * DAY).toISOString(), NOW)).toMatchObject({ level: 'warn', days: 30, note: '還有 30 天，請安排更新' });
  expect(certInfo(new Date(NOW + 31 * DAY).toISOString(), NOW).level).toBe('ok');
  expect(certInfo(new Date(NOW + DAY / 2).toISOString(), NOW)).toMatchObject({ level: 'warn', days: 0, note: '今天到期，請安排更新' });
  expect(certInfo(new Date(NOW - 3 * DAY).toISOString(), NOW)).toMatchObject({ level: 'bad', note: '已過期 3 天，AD 登入會失敗' });
  expect(certInfo(null, NOW)).toMatchObject({ level: 'unknown', days: null });
  expect(certInfo(null, NOW).note).toContain('無法取得');
  expect(certInfo('not a date', NOW).level).toBe('unknown');
});

test('FIX-W4-5 設定頁只顯示 ADR-0023 §2.4 的項目：是否啟用、主機、憑證到期日、密碼檔狀態', () => {
  // 就算伺服器多回了別的欄位，也不顯示連接埠、Base DN、查詢帳號 DN、使用者篩選、CA 憑證
  const extra = { enabled: true, host: HOST, certificate_expires_at: new Date(NOW + 100 * DAY).toISOString(), bind_password: 'present', port: 63636,
    base_dn: 'dc=example,dc=invalid', bind_dn: 'cn=reader,dc=example,dc=invalid', user_filter: '(objectClass=person)', ca_file: '/run/secrets/ad/ca.crt' };
  const out = html(AuthSettingsView, { settings: extra, now: NOW });
  for (const gone of ['連接埠', 'Base DN', '查詢帳號 DN', '使用者篩選', 'CA 憑證', '63636', 'dc=example', 'cn=reader', 'objectClass', 'ca.crt', '不回報', 'auth-unreported']) {
    expect(out, gone).not.toContain(gone);
  }
  expect(out.match(/<dt>/g), 'three rows: host, certificate, password file').toHaveLength(3);
  expect(out).toContain('data-testid="auth-host"');
  expect(out).toContain('data-testid="auth-cert"');
  expect(out).toContain('data-testid="auth-bind-password"');
  expect(Object.keys(authPage), 'the helpers for those rows are gone').not.toContain('settingsRows');
  expect(Object.keys(authPage)).not.toContain('unreportedFields');
});

test('W4-5 設定頁（AD 啟用）：唯讀、講明不能在這裡改、沒有任何密碼欄位', () => {
  const out = html(AuthSettingsView, { settings: { enabled: true, host: HOST, certificate_expires_at: new Date(NOW + 271 * DAY).toISOString(), bind_password: 'present' }, now: NOW });
  expect(out).toContain('data-testid="auth-settings"');
  expect(out).toContain('data-enabled="true"');
  expect(out).toContain('這些設定由伺服器的環境與檔案決定，這裡不能修改');
  expect(out).toContain(HOST);
  expect(out).toContain('data-testid="auth-bind-password"');
  expect(out).toContain('data-state="present"');
  expect(out).toContain('已設定');
  expect(out).toContain('data-testid="auth-cert"');
  expect(out).toContain('還有 271 天');
  expect(out).not.toContain('data-testid="auth-bind-remedy"');
  expect(out, 'read-only: no input at all in the settings card').not.toContain('<input');
  expect(out, 'FIX-W4-5: no note about settings the page is not meant to show').not.toContain('data-testid="auth-unreported"');
  // RW4（D7-103）：到期日的原值在 data-expires，瀏覽器測試可以和 API 逐字比對
  expect(out).toContain(`data-expires="${new Date(NOW + 271 * DAY).toISOString()}"`);
});

test('W4-5 設定頁：密碼檔缺少或權限不對時顯示處理方式', () => {
  const base = { enabled: true, host: HOST, certificate_expires_at: null };
  const missing = html(AuthSettingsView, { settings: { ...base, bind_password: 'missing' }, now: NOW });
  expect(missing).toContain('data-state="missing"');
  expect(missing).toContain('data-testid="auth-bind-remedy"');
  expect(missing).toContain('缺少');
  const bad = html(AuthSettingsView, { settings: { ...base, bind_password: 'bad_mode' }, now: NOW });
  expect(bad).toContain('data-state="bad_mode"');
  expect(bad).toContain('權限不對');
  expect(bad).toContain('chmod');
  expect(bad, 'no certificate: says so').toContain('無法取得');
});

// ---------------------------------------------------------------- W4-6 測試連線
test('W4-6 要查的帳號：1–128 字元，前後空白不算', () => {
  expect(probeNameProblem('')).toBe('請輸入要查的帳號名稱。');
  expect(probeNameProblem('   ')).toBe('請輸入要查的帳號名稱。');
  expect(probeNameProblem('a'.repeat(129))).toBe('帳號名稱最多 128 個字元。');
  expect(probeNameProblem('alice')).toBeNull();
  expect(probeNameProblem('a'.repeat(128))).toBeNull();
});

test('W4-6 失敗原因的中文對照：每一步的每個值，含 timeout 與 incomplete', () => {
  const known: Record<string, string[]> = { tls: ['connect', 'configuration', 'timeout'],
    bind: ['rejected', 'connect', 'bind', 'timeout', 'bind_password_missing', 'bind_password_bad_mode'],
    search: ['not_found', 'ambiguous', 'incomplete', 'search', 'timeout'] };
  for (const [step, details] of Object.entries(known)) {
    for (const d of details) {
      const text = detailText(step, d);
      expect(text, `${step}/${d}`).toMatch(/[一-鿿]/);
      expect(text, `${step}/${d} is not the raw code`).not.toBe(d);
      expect(text, `${step}/${d} is a known reason`).not.toContain('未知的原因');
    }
  }
  expect(detailText('tls', 'timeout')).toContain('時限');
  expect(detailText('search', 'timeout')).toContain('時限');
  expect(detailText('search', 'incomplete')).toContain('截斷');
  expect(detailText('search', 'not_found')).toContain('找不到');
  expect(detailText('search', 'ambiguous')).toContain('不只一筆');
  expect(detailText('bind', 'rejected')).toContain('拒絕');
  expect(detailText('tls', 'connect')).toContain('憑證');
  expect(detailText('bind', 'connect'), 'TLS already passed: not a certificate problem').not.toContain('憑證');
  expect(detailText('bind', 'bind_password_missing')).toContain('密碼檔');
  expect(detailText('bind', 'mystery')).toBe('未知的原因（mystery）');
  expect(detailText('search', '')).toBe('');
  // RW4：每一個原因的文字都不同、各有自己的關鍵字，兩個原因對調會被發現
  const all = Object.entries(known).flatMap(([step, details]) => details.filter((d) => d !== 'timeout').map((d) => detailText(step, d)));
  expect(new Set(all).size).toBe(all.length);
  expect(detailText('tls', 'configuration')).toContain('TLS 設定');
  expect(detailText('bind', 'bind')).toContain('AD 回了錯誤');
  expect(detailText('bind', 'bind_password_bad_mode')).toContain('權限不對');
  expect(detailText('search', 'search')).toContain('搜尋時 AD 回了錯誤');
});

test('W4-6 三個步驟固定順序；缺的步驟標成沒有回報', () => {
  const rows = probeRows({ ok: false, steps: [{ step: 'search', result: 'skipped', detail: '' }, { step: 'tls', result: 'pass', detail: '' },
    { step: 'bind', result: 'fail', detail: 'rejected' }] });
  expect(rows.map((r: { step: string }) => r.step)).toEqual(['tls', 'bind', 'search']);
  expect(rows.map((r: { label: string }) => r.label)).toEqual(['TLS 連線與憑證驗證', '查詢帳號登入', '搜尋指定帳號']);
  expect(rows.map((r: { result: string }) => r.result)).toEqual(['pass', 'fail', 'skipped']);
  expect(rows.map((r: { resultLabel: string }) => r.resultLabel)).toEqual(['通過', '失敗', '未執行']);
  expect(rows[1].reason).toContain('拒絕');
  expect(rows[0].reason).toBe('');
  expect(rows[2].reason, 'skipped says why').toBe('前面的步驟失敗，沒有執行。');
  const partial = probeRows({ ok: false, steps: [{ step: 'tls', result: 'pass', detail: '' }] });
  expect(partial.map((r: { result: string }) => r.result)).toEqual(['pass', 'unknown', 'unknown']);
  expect(partial[1].resultLabel).toBe('沒有回報');
});

test('W4-6 結果畫面：逐步顯示結果與原因；整體成功與否', () => {
  const failed = html(ProbeResultView, { result: { ok: false, steps: [{ step: 'tls', result: 'pass', detail: '' },
    { step: 'bind', result: 'pass', detail: '' }, { step: 'search', result: 'fail', detail: 'incomplete' }] } });
  expect(failed).toContain('data-testid="auth-test-result"');
  expect(failed).toContain('data-ok="false"');
  expect(failed.match(/data-testid="auth-test-step"/g)).toHaveLength(3);
  expect(failed).toMatch(/data-step="search"[^>]*data-result="fail"|data-result="fail"[^>]*data-step="search"/);
  expect(failed).toContain('data-detail="incomplete"');
  expect(failed).toContain('截斷');
  expect(failed).toContain('測試沒有通過');
  const passed = html(ProbeResultView, { result: { ok: true, steps: ['tls', 'bind', 'search'].map((step) => ({ step, result: 'pass', detail: '' })) } });
  expect(passed).toContain('data-ok="true"');
  expect(passed).toContain('三個步驟都通過');
  expect(passed, 'a test never proves a password').toContain('沒有驗證任何人的密碼');
});

test('W4-6 測試連線的表單：只有帳號名稱，沒有密碼欄位', () => {
  const out = html(ProbeForm, {});
  expect(out).toContain('data-testid="auth-test-username"');
  expect(out).toContain('data-testid="auth-test-submit"');
  expect(out).not.toContain('type="password"');
  expect(out).toContain('不需要也不會輸入任何密碼');
});

test('W4-6 測試連線的錯誤對照', () => {
  expect(probeErrorText(err(409, 'ad_not_configured'))).toBe('AD 登入沒有啟用，無法測試。');
  expect(probeErrorText(err(400, 'validation_failed'))).toBe('帳號名稱格式不對（1 到 128 個字元）。');
  expect(probeErrorText(err(403, 'forbidden'))).toBe('你沒有執行這個測試的權限（需要 user_admin）。');
  expect(probeErrorText(err(403, 'password_change_required'))).toBe('請先變更密碼。');
  expect(probeErrorText(err(401, 'unauthenticated'))).toBe('登入已過期，請重新登入。');
  // FIX-W4-6：沒收到回應不能推定測試沒有執行
  expect(probeErrorText(err(0, 'offline'))).toBe('沒有收到測試結果，無法確認測試有沒有執行。請確認連線後再試一次。');
  // FIX-W4-11：來源被拒不是缺角色
  expect(probeErrorText(err(403, 'cross_origin'))).toContain('網站來源');
  expect(probeErrorText(err(403, 'cross_origin'))).not.toContain('user_admin');
  expect(probeErrorText(err(500, 'internal'))).toBe('測試失敗（internal），請稍後再試。');
});

// ---------------------------------------------------------------- W4-7 AD 沒有啟用
test('W4-7 AD 沒有啟用：只使用本機帳號、指向文件、不能測試連線', () => {
  const out = html(AuthSettingsView, { settings: { enabled: false, host: null, certificate_expires_at: null, bind_password: 'missing' }, now: NOW });
  expect(out).toContain('data-enabled="false"');
  expect(out).toContain('目前只使用本機帳號');
  expect(out).toContain('docs/adr/ADR-0023-ad-login-ldaps.md');
  expect(out).toContain('CC_AD_HOST');
  expect(out).toContain('這裡不能修改');
  expect(out, 'a missing password file is not an error while AD is off').not.toContain('data-testid="auth-bind-remedy"');
  expect(out).not.toContain('data-testid="auth-test-form"');
  expect(out).not.toContain('<input');
});

test('FIX-W4-9 AD 沒有啟用但密碼檔權限不對：也顯示處理方式', () => {
  const out = html(AuthSettingsView, { settings: { enabled: false, host: null, certificate_expires_at: null, bind_password: 'bad_mode' }, now: NOW });
  expect(out).toContain('data-enabled="false"');
  expect(out).toContain('data-state="bad_mode"');
  expect(out).toContain('data-testid="auth-bind-remedy"');
  expect(out).toContain('chmod 640');
});

test('FIX-W4-10 重新讀取：進行中不會再開一次；每次重讀都換一輪（舊的測試結果不留）；重讀中不能測試', () => {
  const data = { enabled: true, host: HOST, certificate_expires_at: null, bind_password: 'present' };
  expect(SETTINGS_START).toEqual({ loading: true, round: 1 });
  expect(settingsStep(SETTINGS_START, { type: 'reload' }), 'a click while the first read is running starts nothing').toBe(SETTINGS_START);
  const loaded = settingsStep(SETTINGS_START, { type: 'loaded', data });
  expect(loaded).toEqual({ data, loading: false, round: 1 });
  expect(showsProbe(loaded)).toBe(true);
  const again = settingsStep(loaded, { type: 'reload' });
  expect(again.loading).toBe(true);
  expect(again.round, 'a new round: the test form is mounted anew, its old result is gone').toBe(2);
  expect(again.data, 'the last settings stay visible while reading').toEqual(data);
  expect(showsProbe(again), 'no test against settings that are being read again').toBe(false);
  expect(settingsStep(again, { type: 'reload' }), 'pressing again while reading does not open another connection').toBe(again);
  const other = { ...data, host: 'ldap2.example.invalid' };
  expect(settingsStep(again, { type: 'loaded', data: other })).toEqual({ data: other, loading: false, round: 2 });
  expect(showsProbe(settingsStep(again, { type: 'loaded', data: { ...data, enabled: false } }))).toBe(false);
  // 重讀失敗：一般錯誤保留上一次的內容並說明；被拒（401／403／404）清掉舊設定
  const failed = settingsStep(again, { type: 'failed', error: err(500, 'internal') });
  expect(failed.data).toEqual(data);
  expect(failed.error?.status).toBe(500);
  expect(failed.loading).toBe(false);
  for (const status of [401, 403, 404]) {
    const denied = settingsStep(again, { type: 'failed', error: err(status, 'forbidden') });
    expect(denied.data, `HTTP ${status}: the old settings are not left on screen`).toBeUndefined();
    expect(showsProbe(denied)).toBe(false);
  }
});

// ---------------------------------------------------------------- RW4「測試可能在失敗報告中洩漏密碼」
test('FIX-W4 瀏覽器測試不拿密碼當斷言的值：只斷言布林結果', () => {
  const SECRET = '(fresh|oneTime|again|wrong|password|current|next|confirm)';
  const risky = [
    // a password field compared by value: a failure prints what the field holds
    /(password-(current|new|confirm)|login-password|name=password|getByTestId\(id\))[^;]*\.(toHaveValue|toHaveText|inputValue)\(/,
    // a secret as the expected / unexpected value: a failure prints it next to what was received
    new RegExp(`\\.(toContain|toBe|toEqual|toMatch|toHaveValue|toHaveText)\\(\\s*${SECRET}\\b`),
    // a whole request body kept in a variable: it holds both passwords
    /=\s*route\.request\(\)\.postDataJSON\(\)\s*;/,
    // a secret typed outside the helper that keeps it out of the error message
    new RegExp(`\\.(fill|type)\\(\\s*${SECRET}\\b`),
  ];
  for (const file of ['D7-101.spec.ts', 'D7-102.spec.ts']) {
    const lines = readFileSync(path.resolve(__dirname, '../e2e/ui', file), 'utf8').split('\n');
    const bad = lines.map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line }) => !/^\s*\/\//.test(line) && !line.includes('secret-safe') && risky.some((r) => r.test(line)));
    expect(bad.map(({ n }) => `${file}:${n}`), 'lines that could print a password in a failure report').toEqual([]);
  }
});

test('W4 注意事項：畫面上的範例只用保留的名稱', () => {
  const pages = [html(Login), html(AuthSettingsView, { settings: { enabled: false, host: null, certificate_expires_at: null, bind_password: 'present' }, now: NOW }),
    html(AuthSettingsView, { settings: { enabled: true, host: HOST, certificate_expires_at: null, bind_password: 'bad_mode' }, now: NOW }), html(ProbeForm, {})];
  for (const out of pages) {
    const hosts = out.match(/[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|net|org|local|corp|tw|lan)\b/gi) ?? [];
    expect(hosts, 'no host name other than *.example.invalid').toEqual([]);
    for (const dn of out.match(/dc=[a-z0-9-]+/gi) ?? []) expect(['dc=example', 'dc=invalid']).toContain(dn.toLowerCase());
  }
});
