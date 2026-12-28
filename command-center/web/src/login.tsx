// Login, the forced password change and the "no project yet" hint (W4; ADR-0023 §2.1–2.2, ADR-0026 §2.2).
// The decisions are pure functions (tests/web-unit/p2-auth.spec.ts); the components only wire them to the Engine.
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError } from './api';
import './p2-auth.css';

export type Me = { id?: string; username: string; roles: string[]; version?: number; display_name?: string | null; auth_source?: string;
  must_change_password?: boolean };

type Failure = Pick<ApiError, 'status' | 'code' | 'message'>;
/** The shape of `api` (web/src/api.ts); a parameter of the flows below so that they can be tested without a browser. */
export type Call = <T>(path: string, init?: RequestInit) => Promise<T>;

/** Length as the Engine counts it (Python `len`: code points). `.length` counts UTF-16 units and disagrees outside the BMP. */
export const codePoints = (s: string): number => Array.from(s).length;

/** 403 `cross_origin`: the Engine refused the write because of where the page was opened from. Nothing was checked or changed. */
export const isOriginRefused = (e: Pick<ApiError, 'status' | 'code'>): boolean => e.status === 403 && e.code === 'cross_origin';
export const originRefusedText = (consequence: string): string =>
  `伺服器因為網站來源設定不符而拒絕了這個要求（cross_origin），${consequence}。請聯絡管理員檢查 Engine 的對外網址（CC_PUBLIC_URL）與反向代理的設定。`;

// ---------------------------------------------------------------- login
/** What the login form says after a failed attempt. A 401 is one sentence whatever the server wrote: local or AD account,
 *  known or unknown name, wrong or empty password must not be told apart (ADR-0023 §2.1). */
export function loginErrorText(e: Failure): string {
  if (e.status === 0) return '無法連線到伺服器。';
  if (isOriginRefused(e)) return originRefusedText('帳號與密碼沒有被檢查');
  if (e.status === 429) return '嘗試次數過多，請稍後再試。';
  if (e.status === 503 && e.code === 'ad_unavailable') return '公司帳號（AD）目前無法連線，請稍後再試；本機帳號不受影響。';
  if (e.status >= 500) return '登入暫時失敗，請稍後再試。';
  return '帳號或密碼錯誤。';
}

/** Where a successful login lands: `next` only when it is a path of this site. A browser reads `\` as `/` and drops tab and
 *  newline inside a URL, so those spellings of `//host` are refused as well. */
export function safeNext(next: string | null | undefined): string {
  // eslint-disable-next-line no-control-regex
  return next && next.startsWith('/') && !next.startsWith('//') && !/[\\\u0000-\u001f\u007f]/.test(next) ? next : '/projects';
}

/** The body of POST /auth/login, taken out of the two fields. The password field is emptied here, before anything is sent:
 *  the password (it may be a one-time password) is not in the page while the request is under way. */
export function takeCredentials(username: { value: string }, password: { value: string }): { username: string; password: string } {
  const body = { username: username.value, password: password.value };
  password.value = '';
  return body;
}

export function Login() {
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const passwordField = useRef<HTMLInputElement>(null);
  // After a refusal the fields are enabled again: the account name stays, only the password is typed again.
  useEffect(() => { if (err && !busy) passwordField.current?.focus(); }, [err, busy]);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const username = e.currentTarget.elements.namedItem('username');
    const password = e.currentTarget.elements.namedItem('password');
    if (busy || !(username instanceof HTMLInputElement) || !(password instanceof HTMLInputElement)) return;
    const body = JSON.stringify(takeCredentials(username, password));
    setBusy(true);   // the fields are disabled while waiting: nothing typed meanwhile can be lost or sent twice
    setErr(null);
    try {
      await api('/auth/login', { method: 'POST', body });
      window.location.assign(safeNext(new URLSearchParams(window.location.search).get('next')));
    } catch (ex) {
      setErr(loginErrorText(ex as ApiError));
      setBusy(false);
    }
  };
  return (
    <div className="login-wrap">
      <form className="card login" data-testid="login-form" onSubmit={submit}>
        <h1>Command Center</h1>
        <p className="muted" data-testid="login-help">
          請用 Command Center 的本機帳號登入；若管理員已啟用公司帳號（AD）登入，也可以用公司帳號與公司密碼。與 Planka 帳號分開。
        </p>
        <label>帳號<input name="username" type="text" autoComplete="username" required disabled={busy} data-testid="login-username" /></label>
        {/* current-password on purpose (FIX-W4): password managers fill this form */}
        <label>密碼<input ref={passwordField} name="password" type="password" autoComplete="current-password" required disabled={busy}
          data-testid="login-password" /></label>
        {err && <div className="banner error" role="alert" data-testid="login-error">{err}</div>}
        <button type="submit" disabled={busy} data-testid="login-submit">{busy ? '登入中…' : '登入'}</button>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------- logout (shared by every place that offers it)
const LOGOUT_FAILED = '登出沒有成功，這個瀏覽器的登入可能仍然有效。請再按一次「登出」；在共用的電腦上，登出成功前請不要離開。';

/** Logged out only when the Engine said so, or when the session is known to be gone (401). A request that never arrived leaves
 *  the session alive: the caller stays on the page, shows `message` and offers the button again. */
export async function signOut(call: Call): Promise<{ out: true } | { out: false; message: string }> {
  try {
    await call('/auth/logout', { method: 'POST' });
    return { out: true };
  } catch (ex) {
    const error = ex as ApiError;
    if (error.status === 401) return { out: true };
    try {
      await call('/me');   // answered: the session is still valid
    } catch (again) {
      if ((again as ApiError).status === 401) return { out: true };   // the logout arrived, only its answer was lost
    }
    return { out: false, message: isOriginRefused(error) ? originRefusedText('所以沒有登出，這個瀏覽器的登入仍然有效') : LOGOUT_FAILED };
  }
}

/** 「登出」 with its own failure warning. `onStart` runs before the request (the password form empties its fields there). */
export function LogoutButton({ testid = 'logout', disabled = false, onStart }: { testid?: string; disabled?: boolean; onStart?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const click = async () => {
    onStart?.();
    setBusy(true);
    setErr(null);
    const result = await signOut(api);
    if (result.out) { window.location.assign('/login'); return; }
    setErr(result.message);
    setBusy(false);
  };
  return (
    <>
      <button type="button" className="link" data-testid={testid} disabled={busy || disabled} onClick={click}>{busy ? '登出中…' : '登出'}</button>
      {err && <div className="banner error p2-auth-logout-error" role="alert" data-testid={`${testid}-error`}>{err}</div>}
    </>
  );
}

// ---------------------------------------------------------------- forced password change (ADR-0026 §2.2)
export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 256;

/** Checked before anything is sent; the Engine checks the same rules again. Lengths are code points, as in the Engine. */
export function passwordProblem(v: { current: string; next: string; confirm: string }): string | null {
  if (!v.current) return '請輸入目前的密碼。';
  if (codePoints(v.next) < PASSWORD_MIN) return `新密碼太短：至少要 ${PASSWORD_MIN} 個字元。`;
  if (codePoints(v.next) > PASSWORD_MAX) return `新密碼太長：最多 ${PASSWORD_MAX} 個字元。`;
  if (v.next === v.current) return '新密碼不可與目前的密碼相同。';
  if (v.next !== v.confirm) return '兩次輸入的新密碼不一致。';
  return null;
}

/** POST /auth/change-password failed. The server's own wording is never shown. */
export function changePasswordErrorText(e: Failure): string {
  // No answer is not "not changed": the Engine may have committed the change before the connection broke.
  if (e.status === 0) return '沒有收到伺服器的回應，無法確認密碼是否已變更。';
  if (e.status === 401) return '登入已過期，請重新登入。';
  if (isOriginRefused(e)) return originRefusedText('密碼沒有變更');
  if (e.status === 403) return '目前的密碼不正確。';
  if (e.status === 409 && e.code === 'external_account') return '公司帳號（AD）的密碼不能在這裡修改，請用公司的方式變更。';
  if (e.status === 409) return '帳號資料已被別人更新，已重新讀取。請再輸入一次。';
  if (e.status === 429) return '嘗試次數過多，請稍後再試。';
  if (e.status === 400) {
    // The Engine has one code for both rules; its two messages are the only difference. An unknown message names both.
    if (/different/i.test(e.message)) return '新密碼不可與目前的密碼相同。';
    if (/characters/i.test(e.message)) return `新密碼不符合規則：長度要 ${PASSWORD_MIN} 到 ${PASSWORD_MAX} 個字元。`;
    return `新密碼不符合規則：長度要 ${PASSWORD_MIN} 到 ${PASSWORD_MAX} 個字元，而且不可與目前的密碼相同。`;
  }
  return `變更密碼失敗（${e.code}），請稍後再試。`;
}

/** Only the change-password form is shown. */
export const gateShowsForm = (me: Me | null | undefined): boolean => me?.must_change_password === true;

/** What the gate renders. `unknown`: GET /me gave no account (it failed), so neither the form nor the page is mounted. */
export function gateMode(me: Me | null | undefined): 'form' | 'open' | 'unknown' {
  if (!me) return 'unknown';
  return gateShowsForm(me) ? 'form' : 'open';
}

/** Why the form has no usable `expected_version` and the account must be read again before anything is sent. */
export type RereadWhy = 'conflict' | 'unconfirmed';
/** What the form does next. `retry`: usable again with this version. `reread`: no valid version, only 「重新讀取」 is offered. */
export type GateStep = { kind: 'done' } | { kind: 'login' } | { kind: 'retry'; version: number; message: string }
  | { kind: 'reread'; why: RereadWhy; message: string };

const REREAD_OK: Record<RereadWhy, string> = {
  conflict: '帳號資料已被別人更新，已重新讀取。請再輸入一次。',
  unconfirmed: '已向伺服器確認：密碼沒有變更。請再輸入一次。',
};
const REREAD_FAILED: Record<RereadWhy, string> = {
  conflict: '帳號資料已被別人更新，但重新讀取失敗。請按「重新讀取」，讀到最新的資料後才能再送出。',
  unconfirmed: '沒有收到伺服器的回應，無法確認密碼是否已變更。請不要假設舊密碼仍然有效；連線恢復後按「重新確認」。',
};

/** GET /me decides: no change needed any more (done), still needed (a fresh version to send with), or still unknown. */
export async function rereadAccount(call: Call, why: RereadWhy): Promise<GateStep> {
  try {
    const fresh = await call<Me>('/me');
    if (!gateShowsForm(fresh)) return { kind: 'done' };
    if (typeof fresh.version === 'number') return { kind: 'retry', version: fresh.version, message: REREAD_OK[why] };
  } catch (ex) {
    if ((ex as ApiError).status === 401) return { kind: 'login' };
  }
  return { kind: 'reread', why, message: REREAD_FAILED[why] };
}

/** One POST /auth/change-password and what follows from its answer. */
export async function changePassword(call: Call, version: number, passwords: { current: string; next: string }): Promise<GateStep> {
  try {
    await call('/auth/change-password', { method: 'POST',
      body: JSON.stringify({ expected_version: version, current_password: passwords.current, new_password: passwords.next }) });
    return { kind: 'done' };
  } catch (ex) {
    const error = ex as ApiError;
    if (error.status === 401) return { kind: 'login' };
    // Someone (an administrator, or this account in another window) changed the account: the version is void, read it again.
    if (error.status === 409 && error.code !== 'external_account') return rereadAccount(call, 'conflict');
    if (error.status === 0) return rereadAccount(call, 'unconfirmed');
    return { kind: 'retry', version, message: changePasswordErrorText(error) };
  }
}

function ChangePassword({ me }: { me: Me }) {
  const [version, setVersion] = useState(me.version);
  const [why, setWhy] = useState<RereadWhy>('conflict');
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const currentField = useRef<HTMLInputElement>(null);
  const clear = () => { setCurrent(''); setNext(''); setConfirm(''); };
  const locked = busy || version === undefined;   // without a version nothing may be sent
  useEffect(() => { if (err && !locked) currentField.current?.focus(); }, [err, locked]);

  const apply = (step: GateStep) => {
    if (step.kind === 'login') {
      window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
    } else if (step.kind === 'done') {
      // The address never changed, so loading it again is "the page the user was going to", now with every request allowed.
      setDone(true);
      window.location.reload();
    } else {
      setVersion(step.kind === 'retry' ? step.version : undefined);
      if (step.kind === 'reread') setWhy(step.why);
      setErr(step.message || null);
      setBusy(false);
    }
  };
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy || version === undefined) return;
    const problem = passwordProblem({ current, next, confirm });
    if (problem) { setErr(problem); return; }   // nothing was sent: what was typed stays
    const passwords = { current, next };
    clear();                                    // sent or not from here on, the passwords leave the page
    setBusy(true);
    setErr(null);
    apply(await changePassword(api, version, passwords));
  };
  const reread = async () => {
    setBusy(true);
    apply(await rereadAccount(api, why));
  };

  return (
    <div className="p2-auth-gate" data-testid="password-gate">
      {/* noValidate: the form checks and explains in Chinese itself (passwordProblem); no native bubble, no length cut by the input */}
      <form className="card" data-testid="password-form" onSubmit={submit} aria-labelledby="password-gate-title" noValidate>
        <h1 className="p2-auth-brand">Command Center</h1>
        <h2 id="password-gate-title">請先變更密碼</h2>
        <p className="muted">
          帳號 <strong>{me.username}</strong> 目前用的是管理員設定的一次性密碼，變更後才能使用其他頁面。新密碼至少 {PASSWORD_MIN} 個字元，而且不可與目前的密碼相同。
        </p>
        <label>目前的密碼
          <input ref={currentField} data-testid="password-current" type="password" autoComplete="off" required autoFocus disabled={locked}
            value={current} onChange={(e) => setCurrent(e.target.value)} />
        </label>
        <label>新密碼
          <input data-testid="password-new" type="password" autoComplete="new-password" required disabled={locked}
            value={next} onChange={(e) => setNext(e.target.value)} />
        </label>
        <label>再輸入一次新密碼
          <input data-testid="password-confirm" type="password" autoComplete="new-password" required disabled={locked}
            value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        </label>
        {err && <div className="banner error" role="alert" data-testid="password-error">{err}</div>}
        {version === undefined && !err && <div className="banner error" role="alert" data-testid="password-error">尚未讀到帳號資料，請按「重新讀取」。</div>}
        {done && <p role="status" data-testid="password-done">密碼已變更，正在回到原本的頁面…</p>}
        <div className="controls">
          <button type="submit" data-testid="password-submit" disabled={locked}>{busy && !done ? '處理中…' : '變更密碼'}</button>
          {version === undefined && (
            <button type="button" data-testid="password-reread" disabled={busy} onClick={reread}>{why === 'unconfirmed' ? '重新確認' : '重新讀取'}</button>
          )}
          <LogoutButton testid="password-logout" disabled={busy} onStart={clear} />
        </div>
        <p className="muted small">變更後，這個帳號在其他裝置上的登入會被登出。不想現在變更的話可以先登出。</p>
      </form>
    </div>
  );
}

/** GET /me gave no account: whether a password change is due is unknown, so nothing of the page is shown. */
function UnknownAccount() {
  return (
    <div className="p2-auth-gate" data-testid="gate-unknown">
      <div className="card">
        <h1 className="p2-auth-brand">Command Center</h1>
        <div className="banner error" role="alert">讀不到你的帳號資料，無法確認是否需要先變更密碼，所以沒有顯示頁面內容。請確認連線後重試。</div>
        <div className="controls">
          <button type="button" data-testid="gate-retry" onClick={() => window.location.reload()}>重試</button>
          <LogoutButton testid="gate-logout" />
        </div>
      </div>
    </div>
  );
}

/** Wraps every signed-in page. While `me.must_change_password` is true only the change-password form is rendered — a page of
 *  its own, with its own title and logout, because the shell (menu, sync status, palette) is not rendered around it. The page
 *  itself is not mounted, so it sends no request the Engine would refuse with 403 password_change_required. Without an account
 *  (`me` is null: GET /me failed) the page is not mounted either. */
export function PasswordGate({ me, children }: { me: Me | null; children: ReactNode }) {
  const mode = gateMode(me);
  if (mode === 'form') return <ChangePassword me={me as Me} />;
  return mode === 'open' ? <>{children}</> : <UnknownAccount />;
}

// ---------------------------------------------------------------- signed in, no project yet (ADR-0023 §2.2)
export function noAccessLines(me: Me | null | undefined): string[] {
  if (!me) return [];
  const lines = ['帳號已建立，但還沒有任何專案的權限，請聯絡管理員。'];
  return me.auth_source === 'ad' ? ['你的公司帳號已可登入。', ...lines] : lines;
}

/** For the project list when it is empty: a first AD login creates the account with no role and no project. */
export function NoAccessHint({ me }: { me: Me | null }) {
  const lines = noAccessLines(me);
  if (!me || lines.length === 0) return null;
  return (
    <div className="card p2-auth-hint" role="status" data-testid="no-access-hint" data-auth-source={me.auth_source ?? 'local'}>
      {lines.map((line) => <p key={line}>{line}</p>)}
    </div>
  );
}
