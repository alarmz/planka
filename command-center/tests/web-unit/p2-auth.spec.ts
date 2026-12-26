// W4 (ADR-0023, ADR-0026 §2.2): the parts of web/src/login.tsx and web/src/p2-auth.tsx that need no browser and no Engine.
// Pure functions are called directly; components are rendered to static markup (react-dom/server). The full flows are
// tests/e2e/ui/D7-*.spec.ts (run by the integrator). W4-N = item N of docs/dev/tickets/p2/W4.md.
// Every directory name here is a placeholder (ldap.example.invalid, dc=example,dc=invalid): no real host, DN or account.
import { expect, test } from '@playwright/test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiError } from '../../web/src/api';
// The root tsconfig has no `jsx` option, so it cannot read a .tsx module (TS6142); web/src is type-checked by `npx tsc -p web`.
// @ts-ignore TS6142
import { changePasswordErrorText, gateShowsForm, Login, loginErrorText, NoAccessHint, noAccessLines, PasswordGate, passwordProblem, PASSWORD_MAX, PASSWORD_MIN, safeNext } from '../../web/src/login';
// @ts-ignore TS6142
import { AuthSettingsView, bindPasswordInfo, certInfo, detailText, ProbeForm, probeErrorText, probeNameProblem, ProbeResultView, probeRows, settingsRows, unreportedFields } from '../../web/src/p2-auth';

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
  expect(changePasswordErrorText(err(0, 'offline'))).toBe('無法連線到伺服器，密碼沒有變更。');
  expect(changePasswordErrorText(err(500, 'internal', 'Traceback secret'))).toBe('變更密碼失敗（internal），請稍後再試。');
});

test('W4-3 什麼時候只顯示改密碼表單', () => {
  expect(gateShowsForm({ ...local, must_change_password: true })).toBe(true);
  expect(gateShowsForm(local)).toBe(false);
  expect(gateShowsForm({ username: 'old-engine', roles: [] }), 'an Engine without the field').toBe(false);
  expect(gateShowsForm(null), '/me not answered yet: the page decides, as before').toBe(false);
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
  expect(gated.match(/autocomplete="current-password"/gi)).toHaveLength(1);
  expect(gated.match(/autocomplete="new-password"/gi)).toHaveLength(2);
  expect(gated).toContain('至少 12 個字元');
  expect(gated).toContain('登出');
  expect(gated, 'the account being changed is named').toContain('alice');

  const open = html(PasswordGate, { me: local }, page);
  expect(open).toContain('secret-page');
  expect(open).not.toContain('password-gate');
  expect(html(PasswordGate, { me: null }, page), 'unchanged while /me is loading').toContain('secret-page');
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

test('W4-5 設定列：API 有回的才列出；沒回的欄位另外說明', () => {
  const now = { enabled: true, host: HOST, certificate_expires_at: new Date(NOW + 100 * DAY).toISOString(), bind_password: 'present' };
  expect(settingsRows(now).map((r: { key: string }) => r.key)).toEqual(['host']);
  expect(unreportedFields(now)).toEqual(['連接埠', 'Base DN', '查詢帳號 DN', '使用者篩選', 'CA 憑證檔']);
  const full = { ...now, port: 636, base_dn: 'dc=example,dc=invalid', bind_dn: 'cn=reader,dc=example,dc=invalid', user_filter: '(objectClass=person)',
    ca_file: '/run/secrets/ad/ca.crt' };
  expect(settingsRows(full)).toEqual([
    { key: 'host', label: '主機', value: HOST }, { key: 'port', label: '連接埠', value: '636' },
    { key: 'base_dn', label: 'Base DN', value: 'dc=example,dc=invalid' }, { key: 'bind_dn', label: '查詢帳號 DN', value: 'cn=reader,dc=example,dc=invalid' },
    { key: 'user_filter', label: '使用者篩選', value: '(objectClass=person)' }, { key: 'ca_file', label: 'CA 憑證檔', value: '/run/secrets/ad/ca.crt' }]);
  expect(unreportedFields(full)).toEqual([]);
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
  expect(out, 'fields the API does not report are named, not shown empty').toContain('data-testid="auth-unreported"');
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
  expect(probeErrorText(err(0, 'offline'))).toBe('無法連線到伺服器，測試沒有執行。');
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

test('W4 注意事項：畫面上的範例只用保留的名稱', () => {
  const pages = [html(Login), html(AuthSettingsView, { settings: { enabled: false, host: null, certificate_expires_at: null, bind_password: 'present' }, now: NOW }),
    html(AuthSettingsView, { settings: { enabled: true, host: HOST, certificate_expires_at: null, bind_password: 'bad_mode' }, now: NOW }), html(ProbeForm, {})];
  for (const out of pages) {
    const hosts = out.match(/[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|net|org|local|corp|tw|lan)\b/gi) ?? [];
    expect(hosts, 'no host name other than *.example.invalid').toEqual([]);
    for (const dn of out.match(/dc=[a-z0-9-]+/gi) ?? []) expect(['dc=example', 'dc=invalid']).toContain(dn.toLowerCase());
  }
});
