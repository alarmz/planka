/// <reference types="vite/client" />
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, post, put } from './api';
import { Banner, Crumb, Denied, fmt, usePoll } from './common';

const reasons: Record<string, string> = {
  username_taken: '帳號已存在，請換一個帳號。',
  self_disable: '不能停用自己的帳號。',
  self_role: '不能修改自己的全域角色。',
  last_user_admin: '必須保留最後一位已啟用的使用者管理員。',
  last_owner: '不能移除或降級最後一位有效的專案擁有者。',
  rule_exists: '此帳號已有預設授權，請先移除原規則。',
  external_account: 'AD 密碼須由目錄服務管理。',
  version_conflict: '資料已被別人更新，請核對最新內容後再試。',
  idempotency_conflict: '此請求已使用其他內容送出，請核對最新資料。',
  offline: '目前無法連線，請檢查網路後重試。',
  validation_failed: '欄位格式有誤，請檢查輸入內容。',
};

export function userMessage(error: ApiError) {
  if (error.status === 403) return '需要使用者管理員（user_admin）權限。';
  if (error.status === 404) return '對象已不存在，已要求重新整理清單。';
  if (error.message === 'invalid account fields') return '帳號不可空白、前後不可有空白，最多 128 個字元。';
  if (error.message?.startsWith('password must have')) return '密碼長度須為 12 至 256 個字元。';
  return reasons[error.code] ?? (error.status === 409 ? reasons.version_conflict : '操作失敗，請重新整理後再試。');
}

export const globalRoles = {
  fleet_admin: '管理執行代理程式與機隊。',
  repo_admin: '管理程式庫與整合設定。',
  user_admin: '管理帳號、登入設定與授權，不自動取得專案權限。',
  project_creator: '建立與匯入專案，並可核准或拒絕所有人的提案。',
};

export function roleConfirmation(username: string, role: string, add: boolean) {
  if (role !== 'user_admin') return null;
  return add
    ? '確定授予「' + username + '」user_admin 權限？此人將能' + globalRoles.user_admin
    : '確定移除「' + username + '」的 user_admin 權限？此人將失去管理帳號與授權的權限，所有裝置會立即登出。';
}

export function accountActions(source: string, self: boolean) {
  return { reset: source === 'local', edit: !self };
}

type Me = { id: string; roles: string[] };
type Account = Me & {
  username: string; display_name: string | null; auth_source: string; disabled: boolean;
  last_login_at: string | null; version: number; project_count: number;
};
type Member = { user_id: string; username: string; display_name: string | null; role: string | null; version: number };
type Rule = { id: string; user_id: string; role: string };
type List<T> = { items: T[] };
type Accounts = List<Account> & { next_page: number | null };

export function canManage(roles: string[], id: string, members: Member[]) {
  return roles.includes('user_admin') || members.some(m => m.user_id === id && m.role === 'owner');
}

export function memberBody(target: { version: number }, role: string | null) {
  return { expected_version: target.version, ...(role ? { role } : {}) };
}

// Pure helpers are also loaded by the browserless Playwright suite.
if (typeof document !== 'undefined') void import('./p2-users.css');

const roles: Record<string, string> = { viewer: '檢視者', operator: '操作員', owner: '擁有者' };
function RoleOptions() {
  return <>{Object.entries(roles).map(([role, label]) => <option key={role} value={role}>{label}（{role}）</option>)}</>;
}

/** ADR-0026 U7-002: the member list stays with the project owner and the user administrator. A member who opens the page
 *  is told so (a plain "not found" read as a broken link). */
export function projectDenied(error: Pick<ApiError, 'status'>): string | null {
  return error.status === 403 ? '只有這個專案的擁有者或使用者管理員可以查看與管理成員。' : null;
}

function Failure({ error, project, action = false }: { error: ApiError; project: boolean; action?: boolean }) {
  const reason = project && !action ? projectDenied(error) : null;
  if (reason) return <div className="banner error" role="alert" data-testid="members-denied">{reason}</div>;
  const denied = project && (error.status === 403 || (!action && error.status === 404));
  return denied ? <Denied error={error} /> : <Banner text={userMessage(error)} />;
}

function remove(path: string, body: object) {
  return api(path, { method: 'DELETE', headers: { 'Idempotency-Key': 'web-' + crypto.randomUUID() }, body: JSON.stringify(body) });
}

// Invalidate the entire snapshot after a write. Never enable a second edit against stale versions.
function useSnapshot<T>(load: () => Promise<T>, key: string, project = false) {
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError>();
  const [notice, setNotice] = useState('');
  const stamp = JSON.stringify([key, revision]);
  const read = usePoll(async () => ({ stamp, value: await load() }), 0, [stamp]);
  const data = read.data?.stamp === stamp ? read.data.value : undefined;
  function refresh() { setRevision(n => n + 1); }
  function restart() {
    setError(undefined);
    setNotice('');
    refresh();
  }
  async function run(action: () => Promise<string>, reload = true) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    setNotice('');
    try {
      setNotice(await action());
      if (reload) refresh();
    } catch (e) {
      const failure = e as ApiError;
      setError(failure);
      if ([401, 403, 404, 409].includes(failure.status)) refresh();
    } finally { setBusy(false); }
  }
  const status = <>
    {read.error ? <><Failure error={read.error} project={project} /><button data-testid="retry" onClick={read.reload}>重新載入</button></>
      : !data ? <p role="status">載入中…</p> : null}
    {error && !read.error && <Failure error={error} project={project} action />}
    {(busy || notice) && <p className="banner" role="status">{busy ? '處理中…' : notice}</p>}
  </>;
  return { data: read.error ? undefined : data, status, busy, run, refresh, restart };
}

function Temporary({ value, name, close }: { value: string; name: string; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [message, setMessage] = useState('');
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    function hide() {
      dialog.close();
      close();
    }
    window.addEventListener('pagehide', hide);
    return () => window.removeEventListener('pagehide', hide);
  }, [close]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setMessage('已複製');
    } catch { setMessage('無法自動複製，請選取密碼手動複製。'); }
  }
  return <dialog ref={ref} onCancel={close} aria-label="一次性密碼">
    <h2>{name} 的一次性密碼</h2>
    <p>只顯示這一次，關閉、重新整理或離開後無法再看到。下次登入必須更換密碼。</p>
    <code data-testid="temporary">{value}</code>
    <button data-testid="copy-password" onClick={copy}>複製</button>
    <p role="status">{message}</p>
    <button data-testid="close-password" onClick={close}>關閉</button>
  </dialog>;
}

const accountsPath = (q: string, page: number) => '/users?q=' + encodeURIComponent(q) + '&page=' + page;

export async function ruleNames(rules: Rule[], current: Account[], readPage: (n: number) => Promise<Accounts>,
  cache = new Map<string, string>()) {
  const missing = new Set(rules.map(rule => rule.user_id));
  const names = new Map<string, string>();
  function collect(items: Account[]) {
    for (const u of items) if (missing.delete(u.id)) names.set(u.id, u.username);
  }
  collect(current);
  for (const id of missing) {
    const cached = cache.get(id);
    if (cached !== undefined) {
      names.set(id, cached);
      missing.delete(id);
    }
  }
  let n: number | null = 1;
  while (missing.size && n !== null) {
    const result = await readPage(n);
    collect(result.items);
    n = result.next_page;
  }
  cache.clear();
  for (const [id, name] of names) cache.set(id, name);
  return names;
}

export function UsersPage(_: { go: (p: string) => void }) {
  const ruleCache = useRef(new Map<string, string>());
  const [draft, setDraft] = useState({ username: '', display_name: '', email: '' });
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [secret, setSecret] = useState<{ name: string; value: string }>();
  const path = accountsPath(query, page);
  const { data, status, run, busy, refresh, restart } = useSnapshot(async () => {
    const me = await api<Me>('/me');
    if (!me.roles.includes('user_admin')) throw new ApiError(403, 'forbidden', '');
    const [accounts, rules] = await Promise.all([api<Accounts>(path), api<List<Rule>>('/default-grants')]);
    const names = await ruleNames(rules.items, accounts.items, n => api<Accounts>(accountsPath('', n)), ruleCache.current);
    return { me, accounts, rules: rules.items, names };
  }, path);

  function search(q: string, n = 1) {
    setQuery(q);
    setPage(n);
    restart();
  }
  function create(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const fields = new FormData(form);
    const username = String(fields.get('username'));
    const password = form.elements.namedItem('password') as HTMLInputElement;
    password.value = '';
    const email = String(fields.get('email'));
    void run(async () => {
      const request = post('/users', {
        username, display_name: fields.get('display_name'), password: fields.get('password'), ...(email && { email }),
      });
      fields.delete('password');
      await request;
      setDraft({ username: '', display_name: '', email: '' });
      form.reset();
      // An exact match can be beyond the first page of substring matches.
      let n = 1;
      while (true) {
        const result = await api<Accounts>(accountsPath(username, n)).catch(() => null);
        if (!result) {
          search(username, n);
          return '帳號已建立，請重新確認清單。';
        }
        if (result.items.some(u => u.username === username) || !result.next_page) break;
        n = result.next_page;
      }
      search(username, n);
      return '已建立帳號 ' + username;
    }, false);
  }

  function accountRow(u: Account) {
    const actions = accountActions(u.auth_source, u.id === data?.me.id);
    const base = '/users/' + u.id;
    const version = { expected_version: u.version };
    const toggle = u.disabled ? '啟用' : '停用';
    function changeStatus() {
      if (!confirm('確定要' + toggle + '「' + u.username + '」？' + (u.disabled ? '將允許再次登入。' : '會立即登出所有裝置並禁止登入。'))) return;
      void run(async () => {
        await api(base, { method: 'PATCH', body: JSON.stringify({ ...version, disabled: !u.disabled }) });
        return '已' + toggle + ' ' + u.username;
      });
    }
    function reset() {
      if (!confirm('確定重設「' + u.username + '」的密碼？原密碼將失效，所有裝置會立即登出。')) return;
      void run(async () => {
        const result = await post<{ temporary_password: string }>(base + '/reset-password', version);
        setSecret({ name: u.username, value: result.temporary_password });
        return '';
      }, false);
    }
    function changeRole(role: string, add: boolean) {
      const prompt = roleConfirmation(u.username, role, add);
      if (prompt && !confirm(prompt)) return;
      void run(async () => {
        const url = base + '/roles/' + role;
        await (add ? put(url, version) : remove(url, version));
        return '已更新 ' + u.username + ' 的全域角色。';
      });
    }
    return <tr key={u.id} data-testid="user-row" data-state={u.disabled ? 'disabled' : 'active'}>
      <th scope="row">{u.username}<br />{u.display_name || '—'}</th>
      <td>{u.auth_source === 'ad' ? 'AD' : '本機'} · {u.disabled ? '已停用' : '啟用中'}<br />
        <span className="muted small">{u.last_login_at ? fmt(u.last_login_at) : '尚未登入'}</span></td>
      <td>{u.project_count}</td>
      <td>{u.roles.join('、') || '無'}
        <details><summary data-testid="roles">全域角色與用途</summary>
          {Object.entries(globalRoles).map(([role, description]) =>
            <label key={role}><input type="checkbox" data-testid={'role-' + role} disabled={!actions.edit}
              checked={u.roles.includes(role)} onChange={e => changeRole(role, e.target.checked)} />{role} · {description}</label>)}
        </details>
      </td>
      <td>{actions.edit && <button data-testid="toggle-user" onClick={changeStatus}>{toggle}</button>}
        {actions.reset && <button data-testid="reset-user" onClick={reset}>重設密碼</button>}</td>
    </tr>;
  }

  return <section className="u7" data-testid="users-page">
    <h2>使用者管理</h2>
    {status}
    {secret && <Temporary {...secret} close={() => { setSecret(undefined); refresh(); }} />}
    {data && <fieldset disabled={busy || !!secret}>
      <section className="card">
        <h3>新增本機帳號</h3>
        <form className="controls" onSubmit={create}>
          <label>帳號<input data-testid="new-username" name="username" value={draft.username}
            onChange={e => setDraft({ ...draft, username: e.target.value })} required /></label>
          <label>姓名<input data-testid="new-display" name="display_name" value={draft.display_name}
            onChange={e => setDraft({ ...draft, display_name: e.target.value })} required /></label>
          <label>電子郵件（選填）<input data-testid="new-email" type="email" name="email" value={draft.email}
            onChange={e => setDraft({ ...draft, email: e.target.value })} /></label>
          <label>初始密碼（12 至 256 字元）<input data-testid="new-password" name="password" type="password" autoComplete="new-password" required /></label>
          <button data-testid="create-user">建立帳號</button>
        </form>
      </section>
      <section className="card">
        <h3>帳號清單</h3>
        <form className="controls" onSubmit={e => { e.preventDefault(); search(String(new FormData(e.currentTarget).get('q'))); }}>
          <input data-testid="users-query" name="q" defaultValue={query} aria-label="搜尋帳號、姓名或電子郵件" placeholder="帳號、姓名或電子郵件" />
          <button data-testid="users-search">搜尋</button>
          <button type="button" data-testid="users-clear" onClick={() => search('')}>顯示全部</button>
          <button type="button" data-testid="prev" disabled={page === 1} onClick={() => search(query, page - 1)}>上一頁</button>
          第 {page} 頁 · 每頁 50 筆
          <button type="button" data-testid="next" disabled={!data.accounts.next_page} onClick={() => search(query, page + 1)}>下一頁</button>
        </form>
        {data.accounts.items.length ? <table className="table" data-testid="accounts"><thead><tr>
          <th>帳號／姓名</th><th>來源與狀態／最後登入</th><th>專案數</th><th>全域角色</th><th>操作</th>
        </tr></thead><tbody>{data.accounts.items.map(accountRow)}</tbody></table> : <p>沒有符合條件的帳號。</p>}
      </section>
      <section className="card">
        <h3>預設授權規則</h3>
        <p className="muted">新專案會自動授權。請從上方搜尋或換頁，再從本頁帳號選擇。</p>
        <form className="controls" onSubmit={e => {
          e.preventDefault();
          const body = Object.fromEntries(new FormData(e.currentTarget));
          void run(async () => { await post('/default-grants', body); return '已新增規則。'; });
        }}>
          <select data-testid="rule-user" aria-label="授權帳號" name="user_id" required defaultValue="">
            <option value="">選擇帳號</option>
            {data.accounts.items.map(u => <option key={u.id} value={u.id}>{u.username}</option>)}
          </select>
          <select data-testid="rule-role" aria-label="預設專案角色" name="role"><RoleOptions /></select>
          <button data-testid="add-rule" disabled={!data.accounts.items.length}>新增規則</button>
        </form>
        {!data.rules.length && <p>尚無預設授權規則。</p>}
        {data.rules.map(rule => {
          const name = data.names.get(rule.user_id) ?? rule.user_id;
          return <div className="controls" key={rule.id} data-testid="rule-row">{name} <span className="pill">{roles[rule.role]}</span>
            <button data-testid="remove-rule" onClick={() => {
              if (confirm('移除「' + name + '」的預設規則？既有專案授權會保留。'))
                void run(async () => { await remove('/default-grants', { user_id: rule.user_id }); return '已移除規則。'; });
            }}>移除規則</button>
          </div>;
        })}
        <button data-testid="apply-rules" disabled={!data.rules.length} onClick={() => {
          if (confirm('將所有預設規則套用到全部現有專案？只新增缺少的授權，不覆蓋現有角色。'))
            void run(async () => {
              const result = await post<{ added: number }>('/default-grants/apply', { confirm: true });
              return '已新增 ' + result.added + ' 筆專案授權。';
            });
        }}>套用到現有專案</button>
      </section>
    </fieldset>}
  </section>;
}

export function ProjectMembersPage({ projectId, go }: { projectId: string; go: (p: string) => void }) {
  const base = '/projects/' + projectId + '/members';
  const [found, setFound] = useState<Member | null>();
  const { data, status, run, busy } = useSnapshot(async () => {
    const [me, list] = await Promise.all([api<Me>('/me'), api<List<Member>>(base)]);
    return { members: list.items, edit: canManage(me.roles, me.id, list.items) };
  }, projectId, true);

  function lookup(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const name = String(new FormData(e.currentTarget).get('username'));
    setFound(undefined);
    void run(async () => {
      const result = await api<List<Member>>(base + '?username=' + encodeURIComponent(name));
      setFound(result.items[0] ?? null);
      return '';
    }, false);
  }

  function save(member: Member, role: string | null) {
    const target = '「' + member.username + '」';
    if (!role && !confirm('確定移除' + target + '？將失去此專案權限並立即登出。')) return;
    if (role && member.role && !confirm('確定將' + target + '改為' + roles[role] + '？降級會使成員立即登出。')) return;
    setFound(undefined);
    void run(async () => {
      const path = base + '/' + member.user_id;
      const body = memberBody(member, role);
      await (role ? put(path, body) : remove(path, body));
      return role ? target + '已設為' + roles[role] + '。' : '已移除' + target + '。';
    });
  }

  return <section className="u7" data-testid="members-page">
    <Crumb projectId={projectId} go={go} trail={[{ label: '成員' }]} />
    <h2>專案成員</h2>
    {status}
    {data && <fieldset disabled={busy}>
      {data.edit && <section className="card">
        <h3>加入成員</h3>
        <form className="controls" onSubmit={lookup}>
          <label>完整帳號（區分大小寫）<input name="username" required data-testid="lookup-name" onChange={() => setFound(undefined)} /></label>
          <button data-testid="lookup">搜尋帳號</button>
        </form>
        {found === null && <p role="status">查無此帳號。</p>}
        {found && <form className="controls" onSubmit={e => {
          e.preventDefault();
          save(found, String(new FormData(e.currentTarget).get('role')));
        }}>
          {found.username} {found.display_name}
          {found.role ? <span>已是專案成員（{roles[found.role]}）</span> : <>
            <select name="role" aria-label="新成員角色" data-testid="add-role"><RoleOptions /></select>
            <button data-testid="add-member">加入成員</button>
          </>}
        </form>}
      </section>}
      <section className="card">
        <h3>成員清單{!data.edit && '（唯讀）'}</h3>
        {!data.members.length ? <p>尚無成員。</p> : <table className="table">
          <thead><tr><th>帳號</th><th>姓名</th><th>專案角色</th>{data.edit && <th>操作</th>}</tr></thead>
          <tbody>{data.members.map(m => <tr data-testid="member-row" key={m.user_id} data-state={m.role}>
            <th scope="row">{m.username}</th><td>{m.display_name || '—'}</td>
            <td>{data.edit ? <select data-testid="member-role" aria-label={m.username + ' 的專案角色'}
              value={m.role ?? ''} onChange={e => save(m, e.target.value)}><RoleOptions /></select> : roles[m.role!]}</td>
            {data.edit && <td><button data-testid="remove-member" onClick={() => save(m, null)}>移除成員</button></td>}
          </tr>)}</tbody>
        </table>}
      </section>
    </fieldset>}
  </section>;
}
