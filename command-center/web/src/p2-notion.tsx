import { useEffect, useState } from "react";
import { api, ApiError, post, put, type Dashboard } from "./api";
import { Banner, canWrite, Crumb, Denied, fmt, usePoll } from "./common";
import "./p2-notion.css";

const messages: Record<string, string> = {
  disabled: "專案尚未啟用 Notion。",
  preview_required: "請由專案擁有者重新預覽並確認歸檔。",
  adr_directory_unavailable: "無法讀取 ADR 目錄，請聯絡管理員。",
  version_conflict: "資料已被別人更新，請重新檢查設定。",
  not_shared: "請先在 Notion 將目的地分享給整合並授予編輯權限。",
  tls_required: '請改用 HTTPS 連線後再設定金鑰。',
  validation_failed: '請檢查金鑰格式（8 至 1024 個可列印的 ASCII 字元，不含空格）。',
  notion_unavailable: '目前無法連線至 Notion 或回應異常，請稍後重試。',
  file_credential: '伺服器檔案優先，請由系統管理員在伺服器移除金鑰檔案。',
  credential_invalid: 'Notion 金鑰無效，請檢查金鑰及檔案權限。',
  master_key_unavailable: '伺服器主金鑰無法使用，請聯絡管理員。',
  credential_changed: '金鑰已變更，請重新測試連線。',
  not_configured: '請先由管理員設定 Notion 金鑰。',
  offline: '無法連線至伺服器，請檢查網路。',
};

type ErrorContext = Kind | 'credential' | 'settings';
export function notionError(error: ApiError, context?: ErrorContext) {
  if (error.status === 401) return '登入已逾時，請重新登入。';
  if (error.status === 404 && context === 'task') return '只有已完成的任務可歸檔。';
  if (error.status === 404 && context === 'run') return '請確認執行 ID 已連結至本專案。';
  if (error.code === 'validation_failed' && context !== 'credential') return '請檢查 Notion 設定或文件資料。';
  if (error.code === "secret_detected") return (context === 'settings' ? '不能儲存目的地設定。' : '這份文件不能歸檔。') + `疑似含有秘密（規則 ${error.details?.rule}，第 ${error.details?.line} 行）。`;
  if (error.code === "database_schema") return "請修正資料庫欄位與型別：" + Object.entries(error.details?.required ?? {}).map(([k,v]) => k + "（" + v + "）").join("、");
  if (error.code === 'forbidden') return error.message === 'Password verification failed'
    ? '目前的登入密碼錯誤或嘗試次數過多。' : '需要具備權限的本機帳號。';
  return messages[error.code] ?? 'Notion 操作失敗，請稍後再試。';
}

type Auto = 'spec' | 'task' | 'run';
type Kind = Auto | 'adr';
type Destination = { id: string; kind: 'page' | 'database'; title: string };
type Settings = { version: number; enabled: boolean; destination: string | null; kind: Destination['kind'] | null; auto: Auto[]; confirmed: Kind[] };

export function settingsBody(saved: Settings, draft: Settings) {
  const { destination, kind } = draft.enabled ? draft : saved;
  return destination && kind ? { expected_version: saved.version, enabled: draft.enabled, destination, kind, auto: draft.auto } : null;
}

type Role = string | null | undefined;
type Archive = { state: null | 'done' | 'pending' | 'failed'; url?: string; archived_at?: string; last_error?: string };

export function archiveAction(role: Role, confirmed: boolean, state: Archive['state']) {
  if (!canWrite(role) || (role !== 'owner' && !confirmed) || state === 'pending') return null;
  return state === 'failed' ? '重送' : state === 'done' ? '更新歸檔' : '歸檔到 Notion';
}

export function archiveFailure(reason = '') {
  if (/^(Share the destination|Destination unavailable)/.test(reason)) return messages.not_shared;
  if (reason.startsWith('Notion credential')) return messages.credential_invalid;
  if (reason.startsWith('Notion rejected')) return 'Notion 拒絕內容或屬性，請檢查資料庫欄位。';
  if (reason.startsWith('Document changed')) return '文件已變更，請重新預覽。';
  if (reason.startsWith('Refused export')) return '疑似含有秘密，不能歸檔。';
  if (reason === 'delivery disabled') return '已停用歸檔或變更目的地。';
  if (reason === 'credential changed') return messages.credential_changed;
  if (reason === 'Notion request failed (429)') return '請求過於頻繁，請稍後重試。';
  if (reason === "Notion request failed (-1)" || reason === "Notion request failed (0)") return messages.notion_unavailable;
  const status = /^Notion request failed \((-?\d+)\)$/.exec(reason);
  return status ? 'Notion 請求失敗（代碼 ' + status[1] + '）。' : messages.notion_unavailable;
}

export function Problem({ error, context }: { error: ApiError; context?: ErrorContext }) {
  if ((error.status === 404 && context !== 'task' && context !== 'run') || (error.status === 403 && error.code !== 'tls_required' &&
    !['Password verification failed', '這個動作需要本機帳號'].includes(error.message))) return <Denied error={error} />;
  return <Banner text={notionError(error, context)} />;
}

const integration = '/integrations/notion';
type Credential = {
  status: 'configured' | 'invalid' | 'unset'; source: 'database' | 'file' | 'none';
  configured_by: string | null; configured_at: string | null; last4: string | null; fake: boolean;
};
const statusText = { configured: '已設定', invalid: '無效', unset: '未設定' };
const sources = { database: '畫面輸入', file: '伺服器檔案', none: '無' };

export function canSendSecret(protocol: string, hostname: string) {
  return protocol === 'https:' || (protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname));
}

export function IntegrationsPage(_: { go: (p: string) => void }) {
  const query = usePoll(() => Promise.all([api<Credential>(integration), api<{ auth_source: string }>('/me')]), 0, []);
  return <><h2>整合設定</h2>{query.error ? <Problem error={query.error} /> : query.data
    ? <CredentialPanel secure={canSendSecret(window.location.protocol, window.location.hostname)} initial={query.data[0]} local={query.data[1].auth_source === 'local'} /> : '載入中…'}</>;
}

export function canTestCredential(source: Credential['source'], removing: boolean) {
  return source === 'file' || (source === 'database' && !removing);
}

export function CredentialPanel({ initial, secure, local = true }: { initial: Credential; secure: boolean; local?: boolean }) {
  const [current, setCurrent] = useState(initial);
  const [remove, setRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState('');
  const [error, setError] = useState<ApiError>();
  async function submit(request: Promise<Credential>, testing = false) {
    setBusy(true);
    setError(undefined);
    setResult('');
    try {
      const next = await request;
      setCurrent(next);
      setRemove(false);
      setResult(testing ? (next.status === 'configured' ? '連線成功' : '金鑰驗證失敗，請更換金鑰。')
        : remove ? '已移除金鑰。' : '已儲存金鑰，請測試連線。');
    } catch (e) {
      setError(e as ApiError);
      if ((e as ApiError).code === 'file_credential') {
        setRemove(false);
        setCurrent(await api<Credential>(integration).catch(() => current));
      }
    } finally { setBusy(false); }
  }
  return <section className="card notion">
    <h3>Notion {current.fake && <strong className="pill" data-testid="notion-fake">測試用假 Notion</strong>}</h3>
    <div className="controls" data-testid="notion-status" data-state={current.status}>
      <strong>{statusText[current.status]}</strong>
      <span>來源：{sources[current.source]}</span><span>後四碼：{current.last4?.slice(-4) || '—'}</span>
      <span>設定者：{current.configured_by || '—'}</span><span>設定時間：{fmt(current.configured_at)}</span>
    </div>
    {current.source === 'file' ? <p>{messages.file_credential}</p> :
      !local ? <p>只有本機帳號的管理員可以設定或移除金鑰。</p> :
      !secure ? <p>這個網址不是 HTTPS，不能在這裡輸入金鑰。</p> :
      <form key={String(remove)} onSubmit={event => {
        event.preventDefault();
        const form = event.currentTarget;
        const body = Object.fromEntries(new FormData(form));
        form.reset();
        const path = integration + '/credential';
        void submit(remove ? api<Credential>(path, { method: 'DELETE', body: JSON.stringify(body) }) : put<Credential>(path, body));
      }}>
        {remove ? <p>確定移除所有專案共用的 Notion 金鑰（後四碼 {current.last4?.slice(-4)}）？後續歸檔會停止，已歸檔的頁面會保留。</p>
          : <p>金鑰只供寫入。儲存後所有專案都需重新確認各類文件，排隊中的歸檔會中止。</p>}
        <div className="controls">
          {!remove && <label>Notion API 金鑰<input name="key" required type="password" autoComplete="off" disabled={busy} data-testid="notion-key" /></label>}
          <label>目前的登入密碼<input name="password" required type="password" autoComplete="off" disabled={busy} data-testid="notion-password" /></label>
          <button disabled={busy} data-testid={remove ? 'notion-confirm-remove' : 'notion-save-key'}>{remove ? '確認移除' : current.source === 'none' ? '儲存金鑰' : '更換金鑰'}</button>
          {current.source === 'database' && <button type="button" className="link" disabled={busy} data-testid={remove ? 'notion-cancel-remove' : 'notion-remove'}
            onClick={() => { setRemove(!remove); setError(undefined); setResult(''); }}>{remove ? '取消' : '移除金鑰'}</button>}
        </div>
      </form>}
    {canTestCredential(current.source, remove) && <button data-testid="notion-test" disabled={busy}
      onClick={() => void submit(api<Credential>(integration + '/test', { method: 'POST' }), true)}>測試連線</button>}
    <span role="status" data-testid="notion-result">{busy ? '處理中…' : result}</span>
    {error && <Problem error={error} context="credential" />}
  </section>;
}

const events = { spec: '規格核准', task: '任務完成', run: '測試執行匯入' };
const kinds = Object.keys(events) as Auto[];
const destinationType = { page: '頁面', database: '資料庫' };
type ProjectProps = { projectId: string; go: (p: string) => void };

export function ProjectNotionPage({ projectId, go }: ProjectProps) {
  return <>
    <Crumb projectId={projectId} go={go} trail={[{ label: 'Notion' }]} />
    <h2>Notion 歸檔</h2>
    <ProjectPanel key={projectId} projectId={projectId} />
  </>;
}

function ProjectPanel({ projectId }: { projectId: string }) {
  const path = '/projects/' + projectId + '/notion';
  const query = usePoll(async () => {
    const [settings, dashboard, me] = await Promise.all([api<Settings>(path), api<Dashboard>('/dashboard?project_id=' + projectId),
      api<{ roles: string[] }>('/me')]);
    return { settings, role: dashboard.projects.find(p => p.id === projectId)?.role, admin: me.roles.includes('repo_admin') };
  }, 0, []);
  const [error, setError] = useState<ApiError>();
  const [saved, setSaved] = useState(false);
  if (query.error) return <Problem error={query.error} />;
  if (!query.data) return <>載入中…</>;
  const { settings, role, admin } = query.data;
  return <>
    <section className="card notion">
      <h3>專案設定 · {settings.enabled ? '已啟用' : '未啟用'}</h3>
      <p>歸檔會將文件送到公司網路外的 Notion。各類文件須由專案擁有者首次確認，之後才會自動歸檔。停用會保留已送出的頁面。</p>
      {role === 'owner' ? <Editor key={settings.version} path={path} settings={settings}
        changed={() => { setSaved(false); setError(undefined); }}
        finish={failure => {
          setError(failure);
          setSaved(!failure);
          if (!failure || failure.status === 409) query.reload();
        }} /> :
        <div data-testid="notion-readonly">唯讀 · 目的地：{settings.kind ? destinationType[settings.kind] + ' ' + settings.destination : '尚未設定'}
          <p>自動歸檔：{settings.auto.map(k => events[k]).join('、') || '無'}</p></div>}
      {error && <Problem error={error} context="settings" />}
      {saved && <span role="status" data-testid="notion-saved">已儲存設定</span>}
    </section>
    {settings.enabled && <Documents key={settings.version} path={path} settings={settings} role={role} admin={admin} refresh={query.reload} />}
  </>;
}

type Options = { items: Destination[]; hint: string };
function Editor({ path, settings, changed, finish }: {
  path: string; settings: Settings; changed: () => void; finish: (error?: ApiError) => void;
}) {
  const choices = usePoll(() => api<Options>(path + '/destinations'), 0, []);
  const [draft, setDraft] = useState(settings);
  const [busy, setBusy] = useState(false);
  const items = choices.data?.items ?? [];
  const body = settingsBody(settings, draft);
  const selected = items.find(d => d.id === draft.destination && d.kind === draft.kind);
  function edit(update: Partial<Settings>) {
    changed();
    setDraft({ ...draft, ...update });
  }
  return <form onSubmit={async event => {
    event.preventDefault();
    if (!body || busy) return;
    setBusy(true);
    changed();
    try { await put(path, body); finish(); }
    catch (e) { finish(e as ApiError); }
    finally { setBusy(false); }
  }}>
    <fieldset disabled={busy}>
      <label><input type="checkbox" data-testid="notion-enabled" checked={draft.enabled} onChange={e => edit({ enabled: e.target.checked })} />啟用 Notion</label>
      {settings.destination && <p className="muted">目前目的地：{settings.destination}。變更目的地後需重新確認歸檔。</p>}
      {choices.error ? <Problem error={choices.error} context="settings" /> : !choices.data ? <p>正在載入目的地…</p> :
        items.length === 0 ? <p>請先在 Notion 將頁面或資料庫分享給整合。{choices.data.hint}</p> :
        <label>目的地<select data-testid="notion-destination" disabled={!draft.enabled} value={selected?.id ?? ''} onChange={e => {
          const item = items.find(d => d.id === e.target.value);
          edit({ destination: item?.id ?? null, kind: item?.kind ?? null });
        }}>
          <option value="">請選擇已分享的頁面或資料庫</option>
          {items.map(d => <option key={d.id} value={d.id}>{destinationType[d.kind]} · {d.title || d.id}</option>)}
        </select></label>}
      <button type="button" className="link" data-testid="notion-refresh" onClick={choices.reload}>重新讀取目的地</button>
      <div className="controls">自動歸檔
        {kinds.map(k => <label key={k}><input type="checkbox" data-testid={'notion-auto-' + k} disabled={!draft.enabled}
          checked={draft.auto.includes(k)} onChange={e => edit({ auto: e.target.checked ? [...draft.auto, k] : draft.auto.filter(x => x !== k) })} />
          {events[k]}{draft.auto.includes(k) && !settings.confirmed.includes(k) && '（待首次確認）'}</label>)}
      </div>
      <button data-testid="notion-save" disabled={!body || (draft.enabled && !selected)}>{busy ? '儲存中…' : '儲存設定'}</button>
    </fieldset>
  </form>;
}

type DocContext = { refresh: () => void; path: string; role: Role; settings: Settings };
function Documents(props: DocContext & { admin: boolean }) {
  const [run, setRun] = useState('');
  const [invalid, setInvalid] = useState(false);
  return <>
    <section className="card notion">
      <h3>測試執行報告</h3>
      <form className="controls" onSubmit={e => {
        e.preventDefault();
        const id = String(new FormData(e.currentTarget).get('run')).trim();
        const valid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id);
        setInvalid(!valid);
        setRun(valid ? id : '');
      }}>
        <label>測試執行 ID<input data-testid="notion-run" name="run" required placeholder="從測試執行頁網址複製完整 UUID"
          onChange={() => { setRun(''); setInvalid(false); }} /></label>
        <button data-testid="notion-lookup">查看歸檔狀態</button>
      </form>
      {invalid && <Banner text="請輸入完整的測試執行 ID（UUID）。" />}
      {run && <DocumentStatus key={run} {...props} kind="run" docId={run} />}
    </section>
    {props.admin && canWrite(props.role) && <AdrList {...props} />}
  </>;
}

function AdrList(props: DocContext) {
  const query = usePoll(() => api<{ items: string[] }>(props.path + '/adrs'), 0, []);
  const [doc, setDoc] = useState('');
  return <section className="card notion" data-testid="notion-adrs">
    <h3>架構決策紀錄（ADR）</h3>
    {query.error ? <Problem error={query.error} /> : !query.data ? '載入中…' : !query.data.items.length ? '目前沒有 ADR。' :
      <label>選擇文件<select data-testid="notion-adr" value={doc} onChange={e => setDoc(e.target.value)}>
        <option value="">請選擇 ADR</option>{query.data.items.map(name => <option key={name}>{name}</option>)}
      </select></label>}
    {doc && <DocumentStatus key={doc} {...props} kind="adr" docId={doc} />}
  </section>;
}

type ButtonProps = { projectId: string; kind: Auto; docId: string; role: Role };
export function ArchiveButton(props: ButtonProps) {
  return <ProjectArchive key={props.projectId + '/' + props.kind + '/' + props.docId} {...props} />;
}

const reads = new Map<string, Promise<Settings>>();
export function sharedSettings(path: string, load: () => Promise<Settings>) {
  const pending = reads.get(path);
  if (pending) return pending;
  const request = load().finally(() => reads.delete(path));
  reads.set(path, request);
  return request;
}

// Keep version rows on the same tick even when they mount at different times.
const groups = new Map<string, { listeners: Set<() => void>; timer: number }>();
function ProjectArchive({ projectId, ...doc }: ButtonProps) {
  const path = '/projects/' + projectId + '/notion';
  const query = usePoll(() => sharedSettings(path, () => api<Settings>(path)), 0, []);
  const denied = !!query.error && [401, 403, 404].includes(query.error.status);
  useEffect(() => {
    if (denied) return;
    let group = groups.get(path);
    if (!group) {
      const listeners = new Set<() => void>();
      group = { listeners, timer: window.setInterval(() => listeners.forEach(reload => reload()), 30000) };
      groups.set(path, group);
    }
    group.listeners.add(query.reload);
    return () => {
      group.listeners.delete(query.reload);
      if (!group.listeners.size) {
        window.clearInterval(group.timer);
        groups.delete(path);
      }
    };
  }, [path, query.reload, denied]);
  return <ArchiveView path={path} refresh={query.reload} settings={query.data} error={query.error} {...doc} />;
}

export function ArchiveView({ settings, error, ...doc }: Omit<DocContext, 'settings'> & {
  settings?: Settings; error?: ApiError; kind: Auto; docId: string;
}) {
  if (!settings?.enabled || (error && [401, 403, 404].includes(error.status))) return null;
  return <DocumentStatus key={settings.version} settings={settings} {...doc} />;
}

export function archiveDelay(state?: Archive['state']) {
  return state === 'pending' ? 5000 : 60000;
}

export function archiveBody(role: Role, confirmed: boolean, digest: string) {
  if (role === "owner") return { confirm: digest };
  return role === "operator" && confirmed ? {} : null;
}

type Preview = { digest: string; parent: object; properties: object; batches: object[][] };
const labels = { pending: '排隊中', done: '已歸檔', failed: '失敗' };
function DocumentStatus({ path, settings, role, kind, docId, refresh }: DocContext & { kind: Kind; docId: string }) {
  const url = path + '/' + kind + '/' + encodeURIComponent(docId);
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const query = usePoll(() => api<Archive>(url), 0, []);
  useEffect(() => {
    if (!query.data && !query.error) return;
    if (query.error && [401, 403, 404].includes(query.error.status)) return;
    const timer = window.setTimeout(query.reload, archiveDelay(query.data?.state));
    return () => window.clearTimeout(timer);
  }, [query.data, query.error, query.reload]);
  if (!query.data && query.error) return <Problem error={query.error} context={kind} />;
  if (!query.data) return <span className="muted">載入歸檔狀態中…</span>;
  const record = query.data;
  const confirmed = settings.confirmed.includes(kind);
  const action = archiveAction(role, confirmed, record.state);
  async function send() {
    setBusy(true);
    setError(undefined);
    try {
      if (!preview) {
        setPreview(await post<Preview>(url + '/preview', undefined));
      } else {
        // Only an owner may pass confirm. Operators may submit after type-level consent.
        const body = archiveBody(role, confirmed, preview.digest);
        if (!body) return;
        await post<Archive>(url + '/archive', body);
        setPreview(undefined);
        query.reload();
        if (!confirmed) refresh();
      }
    } catch (e) {
      setPreview(undefined);
      setError(e as ApiError);
      if ((e as ApiError).status === 409) refresh();
    } finally { setBusy(false); }
  }
  return <div className="notion-doc" data-testid="notion-document" data-state={record.state ?? 'none'}>
    <span className="pill">{record.state ? labels[record.state] : '未歸檔'}</span>
    {record.state === 'done' && <>
      {record.url?.startsWith('https://www.notion.so/') && <a data-testid="notion-link" href={record.url} target="_blank" rel="noopener noreferrer">開啟 Notion</a>}
      <span className="small muted">{fmt(record.archived_at)}</span>
    </>}
    {record.state === 'failed' && <span>{archiveFailure(record.last_error)}</span>}
    {role === 'operator' && !confirmed && <span className="muted">待專案擁有者首次確認</span>}
    {action && <button type="button" className="link" data-testid="notion-archive" disabled={busy || !!preview} onClick={send}>{action}</button>}
    {busy && <span role="status">處理中…</span>}
    {error && <Problem error={error} context={kind} />}
    {preview && <dialog className="notion" ref={node => { if (node && !node.open) node.showModal(); }}
      aria-label="歸檔預覽" data-testid="notion-preview" onCancel={e => { e.preventDefault(); if (!busy) setPreview(undefined); }}>
      <h3>歸檔預覽</h3>
      <p>確認後會將以下資料送到公司網路外的 Notion。{!confirmed && '這也會授權此專案後續歸檔同類文件，包含已勾選的自動歸檔。'}</p>
      {role === 'operator' && <p>送出時會採用最新內容與時間，若文件可能已變更，請取消後重新預覽。</p>}
      <strong>目的地</strong><pre>{JSON.stringify(preview.parent, null, 2)}</pre>
      <strong>屬性</strong><pre>{JSON.stringify(preview.properties, null, 2)}</pre>
      {preview.batches.map((batch, i) => <div key={i}><strong>內容批次 {i + 1}／{preview.batches.length}</strong>
        <pre>{JSON.stringify(batch, null, 2)}</pre></div>)}
      <div className="controls">
        <button type="button" data-testid="notion-cancel" disabled={busy} onClick={() => setPreview(undefined)}>取消</button>
        <button type="button" data-testid="notion-confirm" disabled={busy || !action} onClick={send}>{busy ? '送出中…' : '確認送出'}</button>
      </div>
    </dialog>}
  </div>;
}
