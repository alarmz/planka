// Repo 設定 (ADR-0019): GitLab connections/targets for repo_admin, and a project's repository binding for its owner.
// Secrets are server files: this page only shows 已設定 / 缺少 / 權限錯誤 and never asks for a token.
import { useState, type FormEvent } from 'react';
import { api, ApiError, patch, post, put } from './api';
import { Banner, Crumb, Denied, fmt, Link, usePoll } from './common';

export type SecretState = 'present' | 'missing' | 'bad_mode';
export type RepoCheckItem = { name: string; status: 'pass' | 'fail' | 'skipped'; detail: string };
export type RepoCheck = { ok: boolean; checked_at: string; checks: RepoCheckItem[] };
export type RepoTarget = { id: string; connection_id: string; gitlab_project_id: number; project_path: string; last_check: RepoCheck | null;
  check_ok: boolean; version: number; bound_projects?: number };
export type RepoConnection = { id: string; name: string; base_url: string; public_url: string | null; secret_ref: string;
  secrets: Record<'token' | 'ca' | 'webhook', SecretState>; version: number; created_by: string; targets: RepoTarget[] };
export type ProjectRepository = { project_id: string; repo_binding: 'local' | 'gitlab' | null; locked: boolean; can_change: boolean;
  target: { id: string; connection_name: string; project_path: string; gitlab_project_id: number; check_ok: boolean; web_url: string | null } | null };
type TargetChoice = { id: string; connection_name: string; project_path: string; gitlab_project_id: number; check_ok: boolean; checked_at: string | null };

const SECRET_LABEL: Record<SecretState, string> = { present: '已設定', missing: '缺少', bad_mode: '權限錯誤' };
const SECRET_NAME: Record<string, string> = { token: 'Broker token', ca: 'CA 憑證', webhook: 'Webhook secret' };
const CHECK_LABEL: Record<string, string> = {
  secrets: 'Secret 檔案', tls: 'TLS／CA', token: 'Token', project: 'GitLab project', permission: 'Broker 權限', main_protected: 'main 保護',
  webhook: 'Webhook', ci: 'CI 設定',
};
const STATUS_LABEL: Record<string, string> = { pass: '通過', fail: '失敗', skipped: '未檢查' };

function errText(e: unknown): string {
  const x = e as ApiError;
  if (x.status === 403) return '你沒有權限執行這個動作。';
  if (x.status === 409 && x.code === 'name_taken') return '已經有同名的連線。';
  if (x.status === 409 && x.code === 'target_exists') return '這個 GitLab project 已經在此連線下。';
  if (x.status === 409 && x.code === 'version_conflict') return '資料已被別人改過，請重新整理。';
  if (x.status === 409 && x.code === 'target_not_checked') return '這個 GitLab project 的測試連線還沒通過，不能綁定。';
  if (x.status === 409 && x.code === 'binding_locked') return '這個專案已經開工，Repository 不能再改。';
  if (x.status === 400 && x.details && 'allowed_hosts' in x.details) return '這個 GitLab 主機不在伺服器的允許清單內。';
  if (x.status === 400) return `輸入有誤：${x.message}`;
  if (x.status === 0) return 'Engine 目前無法連線。';
  return x.message || '操作失敗';
}

export function CheckResult({ check, testid }: { check: RepoCheck | null; testid: string }) {
  if (!check) return <span className="pill" data-testid={testid} data-ok="none">尚未測試</span>;
  return (
    <details className="check" data-testid={testid} data-ok={check.ok ? 'true' : 'false'}>
      <summary><span className={`pill ${check.ok ? 'ok' : 'bad'}`}>{check.ok ? '連線正常' : '連線有問題'}</span>
        <span className="muted small"> {fmt(check.checked_at)}</span></summary>
      <ul className="checks">
        {check.checks.map((c) => (
          <li key={c.name} data-testid="check-item" data-name={c.name} data-status={c.status}>
            <span className={`pill ${c.status === 'pass' ? 'ok' : c.status === 'fail' ? 'bad' : ''}`}>{STATUS_LABEL[c.status]}</span>
            <strong>{CHECK_LABEL[c.name] ?? c.name}</strong> <span className="muted">{c.detail}</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

function TargetRow({ t, reload }: { t: RepoTarget; reload: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [res, setRes] = useState<RepoCheck | null>(null);
  const run = async () => {
    setBusy(true); setErr(null);
    try { setRes(await post<RepoCheck>(`/repo-targets/${t.id}/check`, {})); reload(); } catch (e) { setErr(errText(e)); }
    setBusy(false);
  };
  const shown = res ?? t.last_check;
  return (
    <tr data-testid="repo-target" data-target-id={t.id} data-project-path={t.project_path}>
      <td><code>{t.project_path}</code><div className="muted small">ID {t.gitlab_project_id}</div></td>
      <td data-testid="target-bound">{t.bound_projects ?? 0}</td>
      <td><CheckResult check={shown} testid="target-check" />{err && <Banner text={err} />}</td>
      <td><button data-testid="target-check-run" onClick={run} disabled={busy}>{busy ? '測試中…' : '測試連線'}</button></td>
    </tr>
  );
}

function ConnectionCard({ c, reload }: { c: RepoConnection; reload: () => void }) {
  const [edit, setEdit] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setErr(null);
    try {
      await patch(`/repo-connections/${c.id}`, { expected_version: c.version, base_url: String(f.get('base_url')),
        public_url: String(f.get('public_url') || '') || null, secret_ref: String(f.get('secret_ref')) });
      setEdit(false); reload();
    } catch (ex) { setErr(errText(ex)); }
  };
  const addTarget = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    setErr(null);
    try {
      await post(`/repo-connections/${c.id}/targets`, { gitlab_project_id: Number(f.get('gitlab_project_id')), project_path: String(f.get('project_path')) });
      form.reset(); reload();
    } catch (ex) { setErr(errText(ex)); }
  };
  return (
    <article className="card" data-testid="repo-connection" data-name={c.name}>
      <header className="row">
        <h3>{c.name}</h3>
        <span className="muted">{c.base_url}</span>
        <button className="link" data-testid="connection-edit" onClick={() => setEdit(!edit)}>{edit ? '取消' : '修改'}</button>
      </header>
      <p className="small">
        Secret 名稱 <code data-testid="connection-secret-ref">{c.secret_ref}</code>：
        {(['token', 'ca', 'webhook'] as const).map((k) => (
          <span key={k} className={`pill ${c.secrets[k] === 'present' ? 'ok' : 'bad'}`} data-testid={`secret-${k}`} data-state={c.secrets[k]}>
            {SECRET_NAME[k]} {SECRET_LABEL[c.secrets[k]]}
          </span>
        ))}
      </p>
      {Object.values(c.secrets).some((s) => s !== 'present') && (
        <p className="muted small" data-testid="secret-hint">
          請維運在伺服器的 secrets 目錄 <code>gitlab/{c.secret_ref}/</code> 放 <code>token</code>、<code>ca.crt</code>、<code>webhook</code>
          三個檔案（不可讓所有人可讀）。這裡不會、也不能輸入 token。
        </p>
      )}
      {edit && (
        <form className="grid-form" data-testid="connection-edit-form" onSubmit={save}>
          <label>GitLab 網址<input name="base_url" defaultValue={c.base_url} required /></label>
          <label>瀏覽器用網址（可空白）<input name="public_url" defaultValue={c.public_url ?? ''} /></label>
          <label>Secret 名稱<input name="secret_ref" defaultValue={c.secret_ref} required /></label>
          <button type="submit">儲存</button>
          <p className="muted small">修改後，這個連線下的 GitLab project 都要重新測試連線。</p>
        </form>
      )}
      <table className="table">
        <thead><tr><th>GitLab project</th><th>綁定的專案數</th><th>測試連線結果</th><th /></tr></thead>
        <tbody>
          {c.targets.map((t) => <TargetRow key={t.id} t={t} reload={reload} />)}
          {c.targets.length === 0 && <tr><td colSpan={4} className="muted">尚未加入 GitLab project</td></tr>}
        </tbody>
      </table>
      <form className="inline-form" data-testid="target-add-form" onSubmit={addTarget}>
        <label>GitLab project ID<input name="gitlab_project_id" type="number" min={1} required /></label>
        <label>路徑（group/project）<input name="project_path" required /></label>
        <button type="submit">加入 GitLab project</button>
      </form>
      {err && <Banner text={err} />}
    </article>
  );
}

export function RepoSettingsPage() {
  const { data, error, reload } = usePoll(() => api<{ connections: RepoConnection[]; allowed_hosts: string[] }>('/repo-settings'), 15000, []);
  const [err, setErr] = useState<string | null>(null);
  if (error && !data) return error.status === 403 ? <Banner text="只有 Repo 管理員（repo_admin）可以開啟 Repo 設定。" /> : <Denied error={error} />;
  const create = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    setErr(null);
    try {
      await post('/repo-connections', { name: String(f.get('name')), base_url: String(f.get('base_url')),
        public_url: String(f.get('public_url') || '') || null, secret_ref: String(f.get('secret_ref')) });
      form.reset(); reload();
    } catch (ex) { setErr(errText(ex)); }
  };
  return (
    <section data-testid="repo-settings">
      <h2>Repo 設定</h2>
      <p className="muted">管理 Command Center 連到哪些 GitLab。Token、CA、webhook secret 放在伺服器檔案，這裡只顯示有沒有設定好。
        專案要用哪個 GitLab project，由該專案的 Owner 在專案的 Repository 頁選。</p>
      {!data ? <p className="muted">載入中…</p> : data.connections.map((c) => <ConnectionCard key={c.id} c={c} reload={reload} />)}
      <article className="card">
        <h3>新增 GitLab 連線</h3>
        <form className="grid-form" data-testid="connection-add-form" onSubmit={create}>
          <label>名稱（英文小寫、數字、-）<input name="name" required pattern="[a-z0-9][a-z0-9\-]{0,39}" /></label>
          <label>GitLab 網址（https）<input name="base_url" required placeholder="https://gitlab.example.com" /></label>
          <label>瀏覽器用網址（可空白）<input name="public_url" /></label>
          <label>Secret 名稱<input name="secret_ref" required pattern="[a-z0-9][a-z0-9\-]{0,39}" /></label>
          <button type="submit">新增連線</button>
        </form>
        {data && <p className="muted small">伺服器允許的 GitLab 主機：{data.allowed_hosts.join('、')}</p>}
        {err && <Banner text={err} />}
      </article>
    </section>
  );
}

export function ProjectRepositoryPage({ projectId, go }: { projectId: string; go: (p: string) => void }) {
  const repo = usePoll(() => api<ProjectRepository>(`/projects/${projectId}/repository`), 10000, [projectId]);
  const choices = usePoll(() => (repo.data?.can_change ? api<{ items: TargetChoice[] }>('/repo-targets') : Promise.resolve({ items: [] as TargetChoice[] })),
    0, [projectId, repo.data?.can_change]);
  const [pick, setPick] = useState<string>('');
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  if (repo.error && !repo.data) return <Denied error={repo.error} />;
  const r = repo.data;
  if (!r) return <p className="muted">載入中…</p>;
  const current = r.repo_binding === 'gitlab' ? `gitlab:${r.target?.id}` : (r.repo_binding ?? 'none');
  const value = pick || current;
  const save = async () => {
    setErr(null); setSaved(false);
    const body = value === 'none' ? { kind: null } : value === 'local' ? { kind: 'local' } : { kind: 'gitlab', target_id: value.slice(7) };
    try { await put(`/projects/${projectId}/repository`, body); setPick(''); setSaved(true); repo.reload(); } catch (e) { setErr(errText(e)); }
  };
  return (
    <section data-testid="project-repository" data-binding={r.repo_binding ?? 'none'} data-locked={r.locked ? 'true' : 'false'}>
      <Crumb projectId={projectId} go={go} trail={[{ label: 'Repository' }]} tab="repository" />
      <h2>Repository</h2>
      <div className="card">
        <p>目前綁定：<strong data-testid="repo-current">
          {r.repo_binding === 'gitlab' && r.target ? `GitLab：${r.target.connection_name} / ${r.target.project_path}`
            : r.repo_binding === 'local' ? 'Command Center 內建 Git（本機）' : '尚未綁定'}
        </strong>
        {r.target?.web_url && <> ・ <a href={r.target.web_url} target="_blank" rel="noreferrer">在 GitLab 開啟</a></>}</p>
        {r.locked && <p className="muted" data-testid="repo-locked">這個專案已經開工，Repository 不能再改（避免工作中途換 repo）。</p>}
        {!r.locked && !r.can_change && <p className="muted" data-testid="repo-readonly">只有這個專案的 Owner 可以修改。</p>}
        {r.can_change && (
          <div className="grid-form">
            <label>改成
              <select data-testid="repo-choice" value={value} onChange={(e) => setPick(e.target.value)}>
                <option value="none">不綁定</option>
                <option value="local">Command Center 內建 Git（本機）</option>
                {(choices.data?.items ?? []).map((c) => (
                  <option key={c.id} value={`gitlab:${c.id}`} disabled={!c.check_ok}>
                    GitLab：{c.connection_name} / {c.project_path}{c.check_ok ? '' : '（測試連線未通過）'}
                  </option>
                ))}
              </select>
            </label>
            <button data-testid="repo-save" onClick={save} disabled={value === current}>儲存</button>
          </div>
        )}
        {saved && <p className="muted" data-testid="repo-saved">已儲存。</p>}
        {err && <Banner text={err} />}
      </div>
    </section>
  );
}
