// Login, the forced password change and the "no project yet" hint (W4; ADR-0023 §2.1–2.2, ADR-0026 §2.2).
// The decisions are pure functions (tests/web-unit/p2-auth.spec.ts); the components only wire them to the Engine.
import { useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError } from './api';
import './p2-auth.css';

export type Me = { id?: string; username: string; roles: string[]; version?: number; display_name?: string | null; auth_source?: string;
  must_change_password?: boolean };

type Failure = Pick<ApiError, 'status' | 'code' | 'message'>;

// ---------------------------------------------------------------- login
/** What the login form says after a failed attempt. A 401 is one sentence whatever the server wrote: local or AD account,
 *  known or unknown name, wrong or empty password must not be told apart (ADR-0023 §2.1). */
export function loginErrorText(e: Failure): string {
  if (e.status === 0) return '無法連線到伺服器。';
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

export function Login() {
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    setBusy(true);
    setErr(null);
    try {
      await api('/auth/login', { method: 'POST', body: JSON.stringify({ username: f.get('username'), password: f.get('password') }) });
      window.location.assign(safeNext(new URLSearchParams(window.location.search).get('next')));
    } catch (ex) {
      setErr(loginErrorText(ex as ApiError));
      setBusy(false);
      // A refused password does not stay in the page; the account name does, so only the password is typed again.
      const password = form.elements.namedItem('password');
      if (password instanceof HTMLInputElement) { password.value = ''; password.focus(); }
    }
  };
  return (
    <div className="login-wrap">
      <form className="card login" data-testid="login-form" onSubmit={submit}>
        <h1>Command Center</h1>
        <p className="muted" data-testid="login-help">
          請用 Command Center 的本機帳號登入；若管理員已啟用公司帳號（AD）登入，也可以用公司帳號與公司密碼。與 Planka 帳號分開。
        </p>
        <label>帳號<input name="username" type="text" autoComplete="username" required /></label>
        <label>密碼<input name="password" type="password" autoComplete="current-password" required /></label>
        {err && <div className="banner error" role="alert" data-testid="login-error">{err}</div>}
        <button type="submit" disabled={busy}>{busy ? '登入中…' : '登入'}</button>
      </form>
    </div>
  );
}

// ---------------------------------------------------------------- forced password change (ADR-0026 §2.2)
export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 256;

/** Checked before anything is sent; the Engine checks the same rules again. */
export function passwordProblem(v: { current: string; next: string; confirm: string }): string | null {
  if (!v.current) return '請輸入目前的密碼。';
  if (v.next.length < PASSWORD_MIN) return `新密碼太短：至少要 ${PASSWORD_MIN} 個字元。`;
  if (v.next.length > PASSWORD_MAX) return `新密碼太長：最多 ${PASSWORD_MAX} 個字元。`;
  if (v.next === v.current) return '新密碼不可與目前的密碼相同。';
  if (v.next !== v.confirm) return '兩次輸入的新密碼不一致。';
  return null;
}

/** POST /auth/change-password failed. The server's own wording is never shown. */
export function changePasswordErrorText(e: Failure): string {
  if (e.status === 0) return '無法連線到伺服器，密碼沒有變更。';
  if (e.status === 401) return '登入已過期，請重新登入。';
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

/** Only the change-password form is shown. `null` (GET /me has not answered, or failed) keeps the page as it was. */
export const gateShowsForm = (me: Me | null | undefined): boolean => me?.must_change_password === true;

function ChangePassword({ me }: { me: Me }) {
  const [version, setVersion] = useState(me.version);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const clear = () => { setCurrent(''); setNext(''); setConfirm(''); };
  const toLogin = () => window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
  // The address never changed, so loading it again is "the page the user was going to", now with every request allowed.
  const proceed = () => { setDone(true); window.location.reload(); };

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const problem = passwordProblem({ current, next, confirm });
    if (problem) { setErr(problem); return; }   // nothing was sent: what was typed stays
    const body = { current_password: current, new_password: next };
    clear();                                    // sent or not from here on, the passwords leave the page
    setBusy(true);
    setErr(null);
    try {
      const expected = version ?? (await api<Me>('/me')).version;
      await api('/auth/change-password', { method: 'POST', body: JSON.stringify({ expected_version: expected, ...body }) });
      proceed();
    } catch (ex) {
      const error = ex as ApiError;
      if (error.status === 401) { toLogin(); return; }
      if (error.status === 409 && error.code !== 'external_account') {
        // Someone (an administrator, or this account in another window) changed the account: read it again.
        try {
          const fresh = await api<Me>('/me');
          if (!gateShowsForm(fresh)) { proceed(); return; }
          setVersion(fresh.version);
        } catch (again) {
          if ((again as ApiError).status === 401) { toLogin(); return; }
        }
      }
      setErr(changePasswordErrorText(error));
      setBusy(false);
    }
  };
  const logout = async () => {
    clear();
    setBusy(true);
    await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
    window.location.assign('/login');
  };

  return (
    <div className="p2-auth-gate" data-testid="password-gate">
      <form className="card" data-testid="password-form" onSubmit={submit} aria-labelledby="password-gate-title">
        <h2 id="password-gate-title">請先變更密碼</h2>
        <p className="muted">
          帳號 <strong>{me.username}</strong> 目前用的是管理員設定的一次性密碼，變更後才能使用其他頁面。新密碼至少 {PASSWORD_MIN} 個字元，而且不可與目前的密碼相同。
        </p>
        <label>目前的密碼
          <input data-testid="password-current" type="password" autoComplete="current-password" required autoFocus disabled={busy}
            value={current} onChange={(e) => setCurrent(e.target.value)} />
        </label>
        <label>新密碼
          <input data-testid="password-new" type="password" autoComplete="new-password" required minLength={PASSWORD_MIN} maxLength={PASSWORD_MAX}
            disabled={busy} value={next} onChange={(e) => setNext(e.target.value)} />
        </label>
        <label>再輸入一次新密碼
          <input data-testid="password-confirm" type="password" autoComplete="new-password" required disabled={busy}
            value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        </label>
        {err && <div className="banner error" role="alert" data-testid="password-error">{err}</div>}
        {done && <p role="status" data-testid="password-done">密碼已變更，正在回到原本的頁面…</p>}
        <div className="controls">
          <button type="submit" data-testid="password-submit" disabled={busy}>{busy && !done ? '處理中…' : '變更密碼'}</button>
          <button type="button" className="link" data-testid="password-logout" disabled={busy} onClick={logout}>登出</button>
        </div>
        <p className="muted small">變更後，這個帳號在其他裝置上的登入會被登出。不想現在變更的話可以先登出。</p>
      </form>
    </div>
  );
}

/** Wraps every signed-in page. While `me.must_change_password` is true only the change-password form is rendered: the page
 *  itself is not mounted, so it sends no request the Engine would refuse with 403 password_change_required. */
export function PasswordGate({ me, children }: { me: Me | null; children: ReactNode }) {
  return gateShowsForm(me) ? <ChangePassword me={me as Me} /> : <>{children}</>;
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
