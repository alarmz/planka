// `/settings/auth` (W4; ADR-0023 §2.4): how login is configured, read-only, and a connection test. user_admin only.
// Nothing here is editable: the Engine reads these settings from its environment and from files on the server, and the page
// never asks for, receives or shows a password. Examples use reserved names only (ldap.example.invalid, dc=example,dc=invalid).
import { useEffect, useReducer, useState, type FormEvent } from 'react';
import { api, ApiError, post } from './api';
import { Banner, Denied, fmt } from './common';
import { codePoints, isOriginRefused, originRefusedText } from './login';
import './p2-auth.css';

/** GET /settings/auth: all the page shows (ADR-0023 §2.4). Anything else an Engine might send is not displayed. */
export type AuthSettings = { enabled: boolean; host: string | null; certificate_expires_at: string | null; bind_password: string };
export type ProbeStep = { step: string; result: string; detail: string };
export type ProbeResult = { ok: boolean; steps: ProbeStep[] };

type Failure = Pick<ApiError, 'status' | 'code'>;
const DAY_MS = 86_400_000;
const PASSWORD_FILE = '$CC_SECRETS_DIR/ad/bind_password';
const DOC = 'docs/adr/ADR-0023-ad-login-ldaps.md';
const FILE_MODE = '擁有者或群組是 Engine 的執行帳號，權限例如 chmod 640（Engine 讀得到，其他使用者讀不到）';

// ---------------------------------------------------------------- settings (pure)
/** State of the query account's password file and what to do about it (the file's content is never read by the page). */
export function bindPasswordInfo(state: string): { label: string; ok: boolean; remedy: string | null } {
  if (state === 'present') return { label: '已設定', ok: true, remedy: null };
  if (state === 'missing') {
    return { label: '缺少', ok: false,
      remedy: `伺服器上沒有 ${PASSWORD_FILE}，或檔案是空白的。請伺服器管理員建立這個檔案：一般檔案（不可以是連結），內容只有查詢帳號的密碼一行，${FILE_MODE}。不需要重新啟動，下一次登入或測試就會讀到。` };
  }
  if (state === 'bad_mode') {
    return { label: '權限不對', ok: false,
      remedy: `${PASSWORD_FILE} 必須是一般檔案（不可以是連結），而且其他使用者讀不到。請伺服器管理員調整：${FILE_MODE}。` };
  }
  return { label: `未知（${state}）`, ok: false, remedy: null };
}

/** The directory server's certificate: how long it is still valid. `null`: no verified TLS connection could be made. */
export function certInfo(expiresAt: string | null | undefined, now: number): { level: 'ok' | 'warn' | 'bad' | 'unknown'; days: number | null; note: string } {
  const t = expiresAt ? Date.parse(expiresAt) : NaN;
  if (Number.isNaN(t)) return { level: 'unknown', days: null, note: '無法取得：連不上 AD，或憑證驗證沒有通過。可以用下面的「測試連線」看是哪一步失敗。' };
  if (t < now) {
    const over = Math.floor((now - t) / DAY_MS);
    return { level: 'bad', days: -over, note: over > 0 ? `已過期 ${over} 天，AD 登入會失敗` : '已過期，AD 登入會失敗' };
  }
  const days = Math.floor((t - now) / DAY_MS);
  if (days > 30) return { level: 'ok', days, note: `還有 ${days} 天` };
  return { level: 'warn', days, note: days === 0 ? '今天到期，請安排更新' : `還有 ${days} 天，請安排更新` };
}

// ---------------------------------------------------------------- connection test (pure)
const STEPS: { step: string; label: string }[] = [
  { step: 'tls', label: 'TLS 連線與憑證驗證' }, { step: 'bind', label: '查詢帳號登入' }, { step: 'search', label: '搜尋指定帳號' },
];
const RESULT_LABEL: Record<string, string> = { pass: '通過', fail: '失敗', skipped: '未執行', unknown: '沒有回報' };
const TIMEOUT = '在時限內沒有完成（三個步驟共用一個時限，最長 10 秒）。請確認 AD 伺服器與網路是否正常。';
const DETAIL: Record<string, Record<string, string>> = {
  tls: {
    connect: '連不上 AD 伺服器，或 TLS 憑證與主機名稱的驗證沒有通過。請檢查主機、連接埠、防火牆與 CA 憑證檔。',
    configuration: '伺服器上的 TLS 設定有問題，例如 CA 憑證檔讀不到或格式不對。',
    timeout: TIMEOUT,
  },
  bind: {
    rejected: 'AD 拒絕查詢帳號登入：查詢帳號 DN 或密碼檔的內容不對，或這個查詢帳號被鎖定、停用。',
    connect: '查詢帳號登入時連線中斷，請再試一次。',
    bind: '查詢帳號登入時 AD 回了錯誤。',
    bind_password_missing: '查詢帳號的密碼檔缺少或是空白的，請看上面「查詢帳號密碼檔」的處理方式。',
    bind_password_bad_mode: '查詢帳號的密碼檔權限不對，請看上面「查詢帳號密碼檔」的處理方式。',
    timeout: TIMEOUT,
  },
  search: {
    not_found: '找不到這個帳號：帳號不存在、已停用，或不在 Base DN 與使用者篩選的範圍內。',
    ambiguous: '找到不只一筆符合的帳號，無法確定是哪一個人；這個帳號無法登入。',
    incomplete: 'AD 把搜尋結果截斷了（筆數、時間或管理上限），無法確認是否只有一筆；這個帳號無法登入。',
    search: '搜尋時 AD 回了錯誤，請檢查 Base DN 與使用者篩選。',
    connect: '搜尋時連線中斷，請再試一次。',
    timeout: TIMEOUT,
  },
};

/** Why a step failed, for people. A reason reported on another step than usual is still explained. */
export function detailText(step: string, detail: string): string {
  if (!detail) return '';
  return DETAIL[step]?.[detail] ?? STEPS.map((s) => DETAIL[s.step][detail]).find(Boolean) ?? `未知的原因（${detail}）`;
}

/** Always the three steps in the same order, whatever order (or however few) the Engine sent. */
export function probeRows(result: ProbeResult): { step: string; label: string; result: string; resultLabel: string; detail: string; reason: string }[] {
  return STEPS.map(({ step, label }) => {
    const got = result.steps.find((s) => s.step === step);
    const outcome = got && got.result in RESULT_LABEL ? got.result : 'unknown';
    const detail = got?.detail ?? '';
    const reason = outcome === 'fail' ? detailText(step, detail) || '沒有說明原因。' : outcome === 'skipped' ? '前面的步驟失敗，沒有執行。' : '';
    return { step, label, result: outcome, resultLabel: RESULT_LABEL[outcome], detail, reason };
  });
}

export function probeNameProblem(name: string): string | null {
  const n = name.trim();
  if (!n) return '請輸入要查的帳號名稱。';
  if (codePoints(n) > 128) return '帳號名稱最多 128 個字元。';   // counted as the Engine counts it
  return null;
}

export function probeErrorText(e: Failure): string {
  // No answer does not mean the Engine did not run the test.
  if (e.status === 0) return '沒有收到測試結果，無法確認測試有沒有執行。請確認連線後再試一次。';
  if (e.status === 401) return '登入已過期，請重新登入。';
  if (isOriginRefused(e)) return originRefusedText('測試沒有執行');
  if (e.status === 403) return e.code === 'password_change_required' ? '請先變更密碼。' : '你沒有執行這個測試的權限（需要 user_admin）。';
  if (e.status === 409 && e.code === 'ad_not_configured') return 'AD 登入沒有啟用，無法測試。';
  if (e.status === 400) return '帳號名稱格式不對（1 到 128 個字元）。';
  return `測試失敗（${e.code}），請稍後再試。`;
}

// ---------------------------------------------------------------- page state (pure)
/** `round` counts the reads: the page fetches once per round and mounts the test form anew for each (its old result is gone). */
export type SettingsState = { data?: AuthSettings; error?: Failure; loading: boolean; round: number };
export type SettingsEvent = { type: 'reload' } | { type: 'loaded'; data: AuthSettings } | { type: 'failed'; error: Failure };
export const SETTINGS_START: SettingsState = { loading: true, round: 1 };

export function settingsStep(s: SettingsState, ev: SettingsEvent): SettingsState {
  // Each read makes the Engine connect to the directory: a read under way is not started again.
  if (ev.type === 'reload') return s.loading ? s : { data: s.data, loading: true, round: s.round + 1 };
  if (ev.type === 'loaded') return { data: ev.data, loading: false, round: s.round };
  // Refused (signed out, role removed): what was read before is no longer this person's to see.
  const refused = [401, 403, 404].includes(ev.error.status);
  return { data: refused ? undefined : s.data, error: ev.error, loading: false, round: s.round };
}

/** The connection test is offered for settings that are enabled and current, not while they are being read again. */
export const showsProbe = (s: SettingsState): boolean => !!s.data?.enabled && !s.loading;

// ---------------------------------------------------------------- views
const READ_ONLY = '這些設定由伺服器的環境與檔案決定，這裡不能修改。';

/** The read-only part of the page: no input, no button. `now` is a parameter so the certificate note can be tested. */
export function AuthSettingsView({ settings: s, now }: { settings: AuthSettings; now: number }) {
  const file = bindPasswordInfo(s.bind_password);
  if (!s.enabled) {
    return (
      <section className="card" data-testid="auth-settings" data-enabled="false">
        <h3>目前只使用本機帳號</h3>
        <p>公司帳號（AD）登入沒有啟用，所有人都用 Command Center 的本機帳號登入。{READ_ONLY}</p>
        <p data-testid="auth-enable-help">
          啟用方式：由伺服器管理員在 Engine 的環境設定 <code>CC_AD_HOST</code>、<code>CC_AD_BASE_DN</code>、<code>CC_AD_BIND_DN</code>（其他
          <code>CC_AD_*</code> 有預設值），把查詢帳號的密碼放在 <code>{PASSWORD_FILE}</code>，再重新啟動 Engine。說明見 <code>{DOC}</code> 的 §2.4。
        </p>
        <p className="muted small">
          已經設定卻仍顯示未啟用時：設定不完整或格式不對會被當成沒有設定（主機只能填主機名稱，不含通訊協定與連接埠），Engine 的 log 會有一行警告。
        </p>
        <p className="muted small" data-testid="auth-bind-password" data-state={s.bind_password}>查詢帳號密碼檔：{file.label}（啟用時才會用到）</p>
        {/* a missing file is expected while AD is off; a file anyone can read is worth fixing either way */}
        {s.bind_password === 'bad_mode' && file.remedy && <div className="p2-auth-remedy" role="alert" data-testid="auth-bind-remedy">處理方式：{file.remedy}</div>}
      </section>
    );
  }
  const cert = certInfo(s.certificate_expires_at, now);
  return (
    <section className="card" data-testid="auth-settings" data-enabled="true">
      <h3>公司帳號（AD）登入：<span className="pill ok">已啟用</span></h3>
      <p className="muted" data-testid="auth-readonly-note">{READ_ONLY}要調整時，請伺服器管理員修改 Engine 的環境變數或檔案後重新啟動 Engine。</p>
      <dl className="p2-auth-rows">
        <Row label="主機"><code data-testid="auth-host">{s.host ?? '—'}</code></Row>
        <Row label="伺服器憑證到期日">
          <span data-testid="auth-cert" data-level={cert.level} data-expires={s.certificate_expires_at ?? ''}>
            {cert.days !== null && <>{fmt(s.certificate_expires_at)} </>}
            <span className={`pill ${cert.level === 'ok' ? 'ok' : cert.level === 'bad' ? 'bad' : 'warn'}`}>{cert.note}</span>
          </span>
        </Row>
        <Row label="查詢帳號密碼檔">
          <span data-testid="auth-bind-password" data-state={s.bind_password}><span className={`pill ${file.ok ? 'ok' : 'bad'}`}>{file.label}</span></span>
          {!file.ok && file.remedy && <div className="p2-auth-remedy" role="alert" data-testid="auth-bind-remedy">處理方式：{file.remedy}</div>}
        </Row>
      </dl>
      <p className="muted small">密碼檔只顯示狀態，內容不會送到瀏覽器。</p>
    </section>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return <><dt>{label}</dt><dd>{children}</dd></>;
}

export function ProbeResultView({ result, username }: { result: ProbeResult; username?: string }) {
  return (
    <div data-testid="auth-test-result" data-ok={String(result.ok)} role="status" aria-live="polite">
      {username && <p className="muted small">查詢的帳號：<code>{username}</code></p>}
      <ol className="p2-auth-steps">
        {probeRows(result).map((r, i) => (
          <li key={r.step} data-testid="auth-test-step" data-step={r.step} data-result={r.result} data-detail={r.detail}>
            <span>{i + 1}. {r.label}</span>
            <span><span className={`pill ${r.result === 'pass' ? 'ok' : r.result === 'fail' ? 'bad' : ''}`}>{r.resultLabel}</span></span>
            <span data-testid="auth-test-reason">{r.reason}</span>
          </li>
        ))}
      </ol>
      <p className="p2-auth-summary" data-testid="auth-test-summary" data-ok={String(result.ok)}>
        {result.ok ? '三個步驟都通過：連線與查詢帳號正常，而且找得到這個帳號。這個測試沒有驗證任何人的密碼。' : '測試沒有通過，請看失敗步驟的原因。'}
      </p>
    </div>
  );
}

/** 「測試連線」: an account name to look up, never a password. One POST, three steps reported.
 *  `onDenied`: the Engine refused (403), so the page reads the settings again and stops showing what this person may not see. */
export function ProbeForm({ onDenied }: { onDenied?: () => void }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [shown, setShown] = useState<{ result: ProbeResult; username: string } | null>(null);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const problem = probeNameProblem(name);
    setShown(null);
    if (problem) { setErr(problem); return; }
    const username = name.trim();
    setBusy(true);
    setErr(null);
    try {
      setShown({ result: await post<ProbeResult>('/settings/auth/test', { username }), username });
    } catch (ex) {
      const error = ex as ApiError;
      if (error.status === 401) { window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname)}`); return; }
      setErr(probeErrorText(error));
      if (error.status === 403 && !isOriginRefused(error)) onDenied?.();
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="card p2-auth-test" data-testid="auth-test">
      <h3>測試連線</h3>
      <p className="muted">
        輸入一個要查的帳號名稱，依序檢查三個步驟：TLS 連線與憑證、查詢帳號登入、搜尋這個帳號。這裡不需要也不會輸入任何密碼。
      </p>
      <form className="controls" data-testid="auth-test-form" onSubmit={submit}>
        <label>要查的帳號名稱{' '}
          <input data-testid="auth-test-username" type="text" autoComplete="off" spellCheck={false} placeholder="例如 alice"
            value={name} disabled={busy} onChange={(e) => setName(e.target.value)} />
        </label>
        <button type="submit" data-testid="auth-test-submit" disabled={busy}>{busy ? '測試中…（最長約 10 秒）' : '測試連線'}</button>
      </form>
      {err && <div className="banner error" role="alert" data-testid="auth-test-error">{err}</div>}
      {shown && <ProbeResultView result={shown.result} username={shown.username} />}
    </section>
  );
}

/** `/settings/auth`: how login is configured and a connection test (user_admin only; read-only settings). */
export function AuthSettingsPage(_: { go: (p: string) => void }) {
  const [state, dispatch] = useReducer(settingsStep, SETTINGS_START);
  const { data, error, loading, round } = state;
  useEffect(() => {
    let alive = true;   // one read per round; an answer that arrives after the page is gone is dropped
    api<AuthSettings>('/settings/auth').then((got) => { if (alive) dispatch({ type: 'loaded', data: got }); }, (ex: ApiError) => {
      if (!alive) return;
      dispatch({ type: 'failed', error: ex });
      if (ex.status === 401) window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname)}`);
    });
    return () => { alive = false; };
  }, [round]);
  const reload = () => dispatch({ type: 'reload' });
  const failure = error && (error.status === 0 ? '無法連線到伺服器，讀不到登入設定。' : `讀取登入設定失敗（${error.code}）。`);
  return (
    <div className="p2-auth" data-testid="auth-settings-page" aria-busy={loading}>
      <h2>登入設定</h2>
      {error && !loading && ([403, 404].includes(error.status) ? <Denied error={error as ApiError} /> : (
        <>
          <Banner text={data ? `${failure}下面是上一次讀到的內容，可能已經過期。` : failure ?? ''} />
          {!data && <button type="button" data-testid="auth-reload" onClick={reload}>重新讀取</button>}
        </>
      ))}
      {loading && <p className="muted" role="status" data-testid="auth-loading">{data ? '重新讀取中…' : '載入中…'}（會實際連線到 AD 一次，沒有回應時最長約 10 秒）</p>}
      {data && (
        <>
          <AuthSettingsView settings={data} now={Date.now()} />
          {/* keyed by the round: a result obtained with the settings read before is not shown next to the ones read now */}
          {showsProbe(state) && <ProbeForm key={round} onDenied={reload} />}
          <p><button type="button" className="link" data-testid="auth-reload" disabled={loading} onClick={reload}>{loading ? '重新讀取中…' : '重新讀取設定'}</button></p>
        </>
      )}
    </div>
  );
}
