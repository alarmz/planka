// PM-7: 專案的里程碑與健康度 (ADR-0028 §8). Health is computed by the Engine from rules; people can only add a note.
// A milestone is a planning label: changing it never touches a task's version or approval.
// Exports for the second wave (docs/dev/PM-CONTRACT.md §2): HealthBadge, NextMilestone, MilestoneSelect.
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { api, ApiError, patch, post, put } from './api';
import { Banner, Crumb, Denied, fmt, Link, usePoll } from './common';
import './pm-project.css';

export type Milestone = { id: string; name: string; target_date: string | null; done: number; total: number; overdue: boolean;
  overdue_days: number };
export type ProjectMilestones = { health: string; health_reasons: string[]; status_note: string | null; status_note_by: string | null;
  status_note_at: string | null; can_edit: boolean; can_edit_note: boolean; items: Milestone[] };
export type NextMilestoneInfo = { name: string; target_date: string | null; done: number; total: number };

export const HEALTH_LABEL: Record<string, string> = { on_track: '正常', at_risk: '有風險', off_track: '落後', inactive: '沒有活動' };
const NOTE_MAX = 500;
const NAME_MAX = 80;

export const overdueText = (m: Pick<Milestone, 'overdue' | 'overdue_days'>): string => (m.overdue ? `逾期 ${m.overdue_days} 天` : '');
export const progressText = (done: number, total: number): string => `完成 ${done}／共 ${total}`;
/** The task page filtered to one milestone (PM-2 reads `milestone_id` and `project_id` from the query string). */
export const tasksHref = (projectId: string, milestoneId: string): string => `/tasks?milestone_id=${milestoneId}&project_id=${projectId}`;

export function milestoneErrorText(e: unknown): string {
  const x = e as ApiError;
  if (x.status === 409) return '這個專案已經有同名的里程碑，請換一個名稱。';
  if (x.status === 403) return '你沒有權限執行這個動作。';
  if (x.status === 404) return '找不到這個項目，可能已經被刪除。';
  if (x.status === 400) return `輸入有誤：${x.message}`;
  if (x.status === 0) return 'Engine 目前無法連線，尚未儲存。';
  return `操作失敗（${x.code ?? x.status}）`;
}

// ---------------------------------------------------------------- small pieces shared with the overview and the task page
/** Health as a coloured dot plus the word; the reasons show on hover and on keyboard focus (and in `title`). */
export function HealthBadge({ health, reasons }: { health: string; reasons: string[] }) {
  const label = HEALTH_LABEL[health] ?? health;
  const has = reasons.length > 0;
  return (
    <span className={`health health-${health}`} data-testid="health-badge" data-health={health} tabIndex={has ? 0 : undefined}
      title={has ? reasons.join('\n') : undefined} aria-label={has ? `健康度：${label}。${reasons.join('；')}` : `健康度：${label}`}>
      <span className="health-dot" aria-hidden="true" />{label}
      {has && <span className="health-tip" role="tooltip" data-testid="health-tip"><ul>{reasons.map((r, i) => <li key={i}>{r}</li>)}</ul></span>}
    </span>
  );
}

export function NextMilestone({ m }: { m: NextMilestoneInfo | null | undefined }) {
  if (!m) return <span className="muted" data-testid="next-milestone" data-empty="true">—</span>;
  return (
    <span className="next-milestone" data-testid="next-milestone">
      <strong>{m.name}</strong>
      {m.target_date && <span className="muted">{m.target_date}</span>}
      <progress max={Math.max(m.total, 1)} value={m.done} aria-label={progressText(m.done, m.total)} />
      <span className="nobr">{m.done}/{m.total}</span>
    </span>
  );
}

/** The task page's 里程碑 field: a dropdown for owner/operator (saved at once), plain text for everyone else. */
export function MilestoneSelect({ taskId, projectId, value, canEdit, onChange }: { taskId: string; projectId: string; value: string | null;
  canEdit: boolean; onChange?: (milestoneId: string | null) => void }) {
  const { data, error } = usePoll(() => api<ProjectMilestones>(`/projects/${projectId}/milestones`), 0, [projectId]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null | undefined>(undefined); // shown until the parent passes the new value
  useEffect(() => setPicked(undefined), [value]);
  const current = picked === undefined ? value : picked;
  const name = data?.items.find((m) => m.id === current)?.name;
  if (!canEdit) {
    return <span data-testid="task-milestone" data-milestone-id={current ?? ''} className={current ? undefined : 'muted'}>
      {current ? name ?? (error ? '（無法載入名稱）' : '…') : '沒有里程碑'}</span>;
  }
  const change = async (next: string | null) => {
    setBusy(true); setErr(null);
    try {
      await put(`/tasks/${taskId}/milestone`, { milestone_id: next });
      setPicked(next); onChange?.(next);
    } catch (e) { setErr(milestoneErrorText(e)); }
    setBusy(false);
  };
  return (
    <span className="milestone-select">
      <select data-testid="task-milestone-select" aria-label="里程碑" value={current ?? ''} disabled={busy || !data}
        onChange={(e) => void change(e.target.value || null)}>
        <option value="">沒有里程碑</option>
        {current && !name && <option value={current}>{data ? '（已刪除的里程碑）' : '載入中…'}</option>}
        {data?.items.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
      </select>
      {error && !data && <span className="muted small">無法載入里程碑清單</span>}
      {err && <span className="pm-inline-error small" role="alert" data-testid="task-milestone-error">{err}</span>}
    </span>
  );
}

// ---------------------------------------------------------------- the page
const onEscape = (fn: () => void) => (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); fn(); } };

export function MilestoneRow({ m, projectId, canEdit, go, reload }: { m: Milestone; projectId: string; canEdit: boolean;
  go: (p: string) => void; reload: () => void }) {
  const [mode, setMode] = useState<'view' | 'edit' | 'delete'>('view');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const fid = useId();
  const editBtn = useRef<HTMLButtonElement>(null);
  const delBtn = useRef<HTMLButtonElement>(null);
  const back = useRef<'edit' | 'delete' | null>(null);
  useEffect(() => { // closing a row's form gives the focus back to the button that opened it
    if (mode !== 'view' || !back.current) return;
    (back.current === 'edit' ? editBtn : delBtn).current?.focus();
    back.current = null;
  }, [mode]);
  const open = (next: 'edit' | 'delete') => { back.current = next; setErr(null); setMode(next); };
  const close = () => { setErr(null); setMode('view'); };
  const save = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const name = String(f.get('name') ?? '').trim();
    if (!name) { setErr('請填寫名稱。'); return; }
    setBusy(true); setErr(null);
    try {
      await patch(`/milestones/${m.id}`, { name, target_date: String(f.get('target_date') ?? '') || null });
      setMode('view'); reload();
    } catch (ex) { setErr(milestoneErrorText(ex)); }
    setBusy(false);
  };
  const remove = async () => {
    setBusy(true); setErr(null);
    try {
      await api(`/milestones/${m.id}`, { method: 'DELETE' });
      back.current = null; reload();
    } catch (ex) { setErr(milestoneErrorText(ex)); }
    setBusy(false);
  };
  const attrs = { 'data-testid': 'milestone-row', 'data-milestone-id': m.id, 'data-overdue': m.overdue ? 'true' : 'false', 'data-mode': mode };
  const progress = (
    <td>
      <span className="ms-progress" data-testid="milestone-progress" data-done={m.done} data-total={m.total}>
        <progress max={Math.max(m.total, 1)} value={m.done} aria-label={progressText(m.done, m.total)} />
        <span className="nobr">{progressText(m.done, m.total)}</span>
      </span>
    </td>
  );
  if (mode === 'edit') {
    return (
      <tr {...attrs} onKeyDown={onEscape(close)}>
        <td className="ms-name">
          <form id={fid} onSubmit={save}>
            <input className="ms-edit-name" name="name" data-testid="milestone-edit-name" aria-label="里程碑名稱" defaultValue={m.name} maxLength={NAME_MAX}
              required autoFocus />
          </form>
          {err && <p className="pm-inline-error small" role="alert" data-testid="milestone-error">{err}</p>}
        </td>
        <td><input form={fid} type="date" name="target_date" data-testid="milestone-edit-date" aria-label="目標日期" defaultValue={m.target_date ?? ''} /></td>
        {progress}
        <td className="ms-actions"><div className="pm-actions">
          <button form={fid} type="submit" data-testid="milestone-edit-save" disabled={busy}>{busy ? '儲存中…' : '儲存'}</button>
          <button type="button" className="secondary" data-testid="milestone-edit-cancel" onClick={close}>取消</button>
        </div></td>
      </tr>
    );
  }
  return (
    <tr {...attrs} onKeyDown={mode === 'delete' ? onEscape(close) : undefined}>
      <td className="ms-name"><Link to={tasksHref(projectId, m.id)} go={go} testid="milestone-tasks-link">{m.name}</Link></td>
      <td data-testid="milestone-date">
        {m.target_date ? <span className="nobr">{m.target_date}</span> : <span className="muted">未設定</span>}
        {m.overdue && <span className="ms-overdue nobr" data-testid="milestone-overdue">{overdueText(m)}</span>}
      </td>
      {progress}
      <td className="ms-actions">
        {canEdit && mode === 'view' && (
          <div className="pm-actions">
            <button type="button" ref={editBtn} className="secondary" data-testid="milestone-edit" aria-label={`編輯里程碑 ${m.name}`} onClick={() => open('edit')}>編輯</button>
            <button type="button" ref={delBtn} className="secondary" data-testid="milestone-delete" aria-label={`刪除里程碑 ${m.name}`} onClick={() => open('delete')}>刪除</button>
          </div>
        )}
        {canEdit && mode === 'delete' && (
          <div className="ms-confirm" role="alertdialog" aria-label={`刪除里程碑 ${m.name}`} data-testid="milestone-delete-confirm">
            <p>確定要刪除「{m.name}」嗎？任務不會被刪除，只會變成沒有里程碑。</p>
            <div className="pm-actions">
              <button type="button" className="danger" data-testid="milestone-delete-yes" disabled={busy} onClick={() => void remove()}>{busy ? '刪除中…' : '刪除里程碑'}</button>
              <button type="button" className="secondary" data-testid="milestone-delete-no" autoFocus onClick={close}>取消</button>
            </div>
            {err && <p className="pm-inline-error small" role="alert" data-testid="milestone-error">{err}</p>}
          </div>
        )}
      </td>
    </tr>
  );
}

function AddMilestone({ projectId, reload }: { projectId: string; reload: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const add = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    const name = String(f.get('name') ?? '').trim();
    if (!name) { setErr('請填寫名稱。'); return; }
    const date = String(f.get('target_date') ?? '');
    setBusy(true); setErr(null);
    try {
      await post(`/projects/${projectId}/milestones`, date ? { name, target_date: date } : { name });
      form.reset(); reload();
    } catch (ex) { setErr(milestoneErrorText(ex)); }
    setBusy(false);
  };
  return (
    <div className="card pad ms-add">
      <h3>新增里程碑</h3>
      <form className="inline-form" data-testid="milestone-add" onSubmit={add}>
        <label>名稱<input name="name" data-testid="milestone-add-name" maxLength={NAME_MAX} required placeholder="例如：v1 上線" /></label>
        <label>目標日期（可不填）<input type="date" name="target_date" data-testid="milestone-add-date" /></label>
        <button type="submit" data-testid="milestone-add-submit" disabled={busy}>{busy ? '新增中…' : '新增里程碑'}</button>
      </form>
      {err && <p className="pm-inline-error" role="alert" data-testid="milestone-add-error">{err}</p>}
    </div>
  );
}

function StatusNote({ projectId, d, reload }: { projectId: string; d: ProjectMilestones; reload: () => void }) {
  const [text, setText] = useState<string | null>(null); // null: not editing
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  useEffect(() => {
    if (text === null && wasEditing.current) opener.current?.focus();
    wasEditing.current = text !== null;
  }, [text]);
  const close = () => { setErr(null); setText(null); };
  const count = text === null ? 0 : [...text].length;
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (text === null || count > NOTE_MAX) return;
    setBusy(true); setErr(null);
    try {
      await put(`/projects/${projectId}/status-note`, { note: text.trim() });
      setText(null); reload();
    } catch (ex) { setErr(milestoneErrorText(ex)); }
    setBusy(false);
  };
  return (
    <div className="status-note" data-testid="status-note">
      <h3>Owner 的備註</h3>
      {text === null ? (
        <>
          {d.status_note
            ? <p className="status-note-text" data-testid="status-note-text">{d.status_note}</p>
            : <p className="status-note-text muted" data-testid="status-note-text" data-empty="true">尚未填寫備註。</p>}
          {d.status_note && d.status_note_by && <p className="muted small">{d.status_note_by}，{fmt(d.status_note_at)}</p>}
          {d.can_edit_note && <div className="pm-actions"><button type="button" ref={opener} className="secondary" data-testid="status-note-edit"
            onClick={() => setText(d.status_note ?? '')}>編輯備註</button></div>}
        </>
      ) : (
        <form onSubmit={save} onKeyDown={onEscape(close)}>
          <textarea data-testid="status-note-input" aria-label="備註" value={text} rows={3} autoFocus onChange={(e) => setText(e.target.value)}
            placeholder="用一句話說明專案現在的狀況。備註不會改變系統算出來的健康度。" />
          <div className="pm-actions">
            <button type="submit" data-testid="status-note-save" disabled={busy || count > NOTE_MAX}>{busy ? '儲存中…' : '儲存備註'}</button>
            <button type="button" className="secondary" data-testid="status-note-cancel" onClick={close}>取消</button>
            <span className={count > NOTE_MAX ? 'count-over small' : 'muted small'} data-testid="status-note-count">{count} / {NOTE_MAX}{count > NOTE_MAX && '，超過上限'}</span>
          </div>
          {err && <p className="pm-inline-error" role="alert" data-testid="status-note-error">{err}</p>}
        </form>
      )}
    </div>
  );
}

export function MilestonesPage({ projectId, go }: { projectId: string; go: (p: string) => void }) {
  const { data, error, reload } = usePoll(() => api<ProjectMilestones>(`/projects/${projectId}/milestones`), 5000, [projectId]);
  return (
    <section data-testid="milestones-page">
      <Crumb projectId={projectId} go={go} trail={[{ label: '里程碑' }]} tab="milestones" />
      <h2>里程碑</h2>
      {error && !data && (
        <div data-testid="milestones-error">
          <Denied error={error} />
          {![403, 404].includes(error.status) && <button type="button" className="secondary" data-testid="milestones-retry" onClick={reload}>重試</button>}
        </div>
      )}
      {!error && !data && <p className="muted pm-state" data-testid="milestones-loading">載入中…</p>}
      {data && (
        <>
          <div className="card pad health-card" data-testid="project-health" data-health={data.health} data-can-edit={data.can_edit ? 'true' : 'false'}>
            <div>
              <h3>專案健康度</h3>
              <HealthBadge health={data.health} reasons={[]} />
              {data.health_reasons.length > 0
                ? <ul className="health-reasons" data-testid="health-reasons">{data.health_reasons.map((r, i) => <li key={i} data-testid="health-reason">{r}</li>)}</ul>
                : <p className="muted small" data-testid="health-reasons" data-empty="true">{data.health === 'inactive' ? '這個專案還沒有已核准的任務。' : '目前沒有需要注意的事項。'}</p>}
              <p className="muted small">健康度由系統依任務與里程碑的狀況算出，不能手動修改。</p>
            </div>
            <StatusNote projectId={projectId} d={data} reload={reload} />
          </div>
          {data.items.length === 0 ? (
            <div className="card pm-state muted" data-testid="milestones-empty">
              還沒有里程碑。{data.can_edit ? '在下面新增第一個，再到任務頁把任務歸到里程碑。' : '專案的 owner 或 operator 可以新增。'}
            </div>
          ) : (
            <div className="card">
              <table className="table milestones-table" data-testid="milestones-table">
                <thead><tr><th>名稱</th><th>目標日期</th><th>進度</th><th><span className="muted">{data.can_edit ? '操作' : ''}</span></th></tr></thead>
                <tbody>{data.items.map((m) => <MilestoneRow key={m.id} m={m} projectId={projectId} canEdit={data.can_edit} go={go} reload={reload} />)}</tbody>
              </table>
            </div>
          )}
          {data.can_edit && <AddMilestone projectId={projectId} reload={reload} />}
        </>
      )}
    </section>
  );
}
