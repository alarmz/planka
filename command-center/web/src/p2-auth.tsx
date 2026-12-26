// `/settings/auth` (W4; ADR-0023 §2.4): how login is configured, read-only, and a connection test. user_admin only.
// Nothing here is editable: the Engine reads these settings from its environment and from files on the server, and the page
// never asks for, receives or shows a password. Examples use reserved names only (ldap.example.invalid, dc=example,dc=invalid).
import { useState, type FormEvent } from 'react';
import { api, ApiError, post } from './api';
import { Banner, Denied, fmt, usePoll } from './common';
import './p2-auth.css';

/** GET /settings/auth. The first four fields are the contract today; the optional ones are shown when an Engine reports them. */
export type AuthSettings = { enabled: boolean; host: string | null; certificate_expires_at: string | null; bind_password: string;
  port?: number | null; base_dn?: string | null; bind_dn?: string | null; user_filter?: string | null; ca_file?: string | null };
export type ProbeStep = { step: string; result: string; detail: string };
export type ProbeResult = { ok: boolean; steps: ProbeStep[] };

type Failure = Pick<ApiError, 'status' | 'code'>;
const DAY_MS = 86_400_000;
const PASSWORD_FILE = '$CC_SECRETS_DIR/ad/bind_password';
const DOC = 'docs/adr/ADR-0023-ad-login-ldaps.md';

// ---------------------------------------------------------------- settings (pure)
const FIELDS: { key: 'host' | 'port' | 'base_dn' | 'bind_dn' | 'user_filter' | 'ca_file'; label: string; env: string }[] = [
  { key: 'host', label: '主機', env: 'CC_AD_HOST' }, { key: 'port', label: '連接埠', env: 'CC_AD_PORT' },
  { key: 'base_dn', label: 'Base DN', env: 'CC_AD_BASE_DN' }, { key: 'bind_dn', label: '查詢帳號 DN', env: 'CC_AD_BIND_DN' },
  { key: 'user_filter', label: '使用者篩選', env: 'CC_AD_USER_FILTER' }, { key: 'ca_file', label: 'CA 憑證檔', env: 'CC_AD_CA_FILE' },
];
const reported = (s: AuthSettings, key: (typeof FIELDS)[number]['key']) => s[key] !== undefined && s[key] !== null && s[key] !== '';

/** The settings the Engine reported, in a fixed order. */
export function settingsRows(s: AuthSettings): { key: string; label: string; value: string }[] {
  return FIELDS.filter((f) => reported(s, f.key)).map((f) => ({ key: f.key, label: f.label, value: String(s[f.key]) }));
}

/** Labels of the settings this Engine does not report: the page says so instead of showing them empty. */
export const unreportedFields = (s: AuthSettings): string[] => FIELDS.filter((f) => !reported(s, f.key)).map((f) => f.label);
const unreportedEnv = (s: AuthSettings): string[] => FIELDS.filter((f) => !reported(s, f.key)).map((f) => f.env);

/** State of the query account's password file and what to do about it (the file's content is never read by the page). */
export function bindPasswordInfo(state: string): { label: string; ok: boolean; remedy: string | null } {
  if (state === 'present') return { label: '已設定', ok: true, remedy: null };
  if (state === 'missing') {
    return { label: '缺少', ok: false,
      remedy: `伺服器上沒有 ${PASSWORD_FILE}，或檔案是空白的。請伺服器管理員建立這個檔案，內容只有查詢帳號的密碼一行，再依下一項設定權限。不需要重新啟動，下一次登入或測試就會讀到。` };
  }
  if (state === 'bad_mode') {
    return { label: '權限不對', ok: false,
      remedy: `${PASSWORD_FILE} 必須是一般檔案（不可以是連結），Engine 的執行帳號讀得到，而且其他使用者讀不到。請伺服器管理員調整擁有者與權限，例如 chmod 640（擁有者或群組是 Engine 的執行帳號）。` };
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
  if (n.length > 128) return '帳號名稱最多 128 個字元。';
  return null;
}

export function probeErrorText(e: Failure): string {
  if (e.status === 0) return '無法連線到伺服器，測試沒有執行。';
  if (e.status === 401) return '登入已過期，請重新登入。';
  if (e.status === 403) return e.code === 'password_change_required' ? '請先變更密碼。' : '你沒有執行這個測試的權限（需要 user_admin）。';
  if (e.status === 409 && e.code === 'ad_not_configured') return 'AD 登入沒有啟用，無法測試。';
  if (e.status === 400) return '帳號名稱格式不對（1 到 128 個字元）。';
  return `測試失敗（${e.code}），請稍後再試。`;
}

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
      </section>
    );
  }
  const cert = certInfo(s.certificate_expires_at, now);
  const missing = unreportedFields(s);
  return (
    <section className="card" data-testid="auth-settings" data-enabled="true">
      <h3>公司帳號（AD）登入：<span className="pill ok">已啟用</span></h3>
      <p className="muted" data-testid="auth-readonly-note">{READ_ONLY}要調整時，請伺服器管理員修改 Engine 的環境變數或檔案後重新啟動 Engine。</p>
      <dl className="p2-auth-rows">
        {settingsRows(s).map((r) => <Row key={r.key} label={r.label}><code data-testid={`auth-${r.key}`}>{r.value}</code></Row>)}
        <Row label="伺服器憑證到期日">
          <span data-testid="auth-cert" data-level={cert.level}>
            {cert.days !== null && <>{fmt(s.certificate_expires_at)} </>}
            <span className={`pill ${cert.level === 'ok' ? 'ok' : cert.level === 'bad' ? 'bad' : 'warn'}`}>{cert.note}</span>
          </span>
        </Row>
        <Row label="查詢帳號密碼檔">
          <span data-testid="auth-bind-password" data-state={s.bind_password}><span className={`pill ${file.ok ? 'ok' : 'bad'}`}>{file.label}</span></span>
          {!file.ok && file.remedy && <div className="p2-auth-remedy" role="alert" data-testid="auth-bind-remedy">處理方式：{file.remedy}</div>}
        </Row>
      </dl>
      {missing.length > 0 && (
        <p className="muted small" data-testid="auth-unreported">
          {missing.join('、')}：這一版的伺服器不回報這些值，請在伺服器上查看 Engine 的環境變數（{unreportedEnv(s).join('、')}）。
        </p>
      )}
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

/** 「測試連線」: an account name to look up, never a password. One POST, three steps reported. */
export function ProbeForm() {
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
          <input data-testid="auth-test-username" type="text" autoComplete="off" spellCheck={false} maxLength={128} placeholder="例如 alice"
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
  const settings = usePoll(() => api<AuthSettings>('/settings/auth'), 0, []);
  const { data, error } = settings;
  return (
    <div className="p2-auth" data-testid="auth-settings-page">
      <h2>登入設定</h2>
      {error && !data && ([403, 404].includes(error.status) ? <Denied error={error} /> : (
        <>
          <Banner text={error.status === 0 ? '無法連線到伺服器，讀不到登入設定。' : `讀取登入設定失敗（${error.code}）。`} />
          <button type="button" data-testid="auth-reload" onClick={settings.reload}>重新讀取</button>
        </>
      ))}
      {!error && !data && <p className="muted" data-testid="auth-loading">載入中…（會實際連線到 AD 一次，沒有回應時最長約 10 秒）</p>}
      {data && (
        <>
          <AuthSettingsView settings={data} now={Date.now()} />
          {data.enabled && <ProbeForm />}
          <p><button type="button" className="link" data-testid="auth-reload" onClick={settings.reload}>重新讀取設定</button></p>
        </>
      )}
    </div>
  );
}
