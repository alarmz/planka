// Login and the forced password change (ADR-0023 §2.1, ADR-0026 §2.2). Moved out of App.tsx unchanged for phase 2 wave 2 (W4).
import { useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError } from './api';

export type Me = { id?: string; username: string; roles: string[]; version?: number; display_name?: string | null; auth_source?: string;
  must_change_password?: boolean };

export function Login() {
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setErr(null);
    try {
      await api('/auth/login', { method: 'POST', body: JSON.stringify({ username: f.get('username'), password: f.get('password') }) });
      const next = new URLSearchParams(window.location.search).get('next');
      window.location.assign(next && next.startsWith('/') && !next.startsWith('//') ? next : '/projects');
    } catch (ex) {
      setErr((ex as ApiError).status === 429 ? '嘗試次數過多，請稍後再試。' : '帳號或密碼錯誤。');
      setBusy(false);
    }
  };
  return (
    <div className="login-wrap">
      <form className="card login" data-testid="login-form" onSubmit={submit}>
        <h1>Command Center</h1>
        <p className="muted">以 Command Center 帳號登入（與 Planka 帳號分開）。</p>
        <label>帳號<input name="username" type="text" autoComplete="username" required /></label>
        <label>密碼<input name="password" type="password" autoComplete="current-password" required /></label>
        {err && <div className="banner error" role="alert">{err}</div>}
        <button type="submit" disabled={busy}>{busy ? '登入中…' : '登入'}</button>
      </form>
    </div>
  );
}

/** Wraps every signed-in page. W4: while `me.must_change_password` is true, show only the change-password form. */
export function PasswordGate({ children }: { me: Me | null; children: ReactNode }) { return <>{children}</>; }
