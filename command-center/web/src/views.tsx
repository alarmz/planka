// PM-4 儲存的 view (ADR-0028 §5, docs/dev/PM-CONTRACT.md §4.1): the list of views at the left of the task page and the
// save buttons at the right of its toolbar. tasks.tsx mounts `ViewSidebar` and `ViewActions`; names and props are fixed.
//
// The address always carries the whole screen; `view=<id>` only says which view it came from. So the task page never needs
// to know what a view stores: a click here goes to `/tasks?<the view's conditions>&view=<id>`, and a short link that has
// only `view=<id>` is completed here (replace, no extra history entry). The rules are the pure functions in the first half
// of this file (tests/web-unit/views.spec.ts); the second half is the two mounted components.
import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent, type MouseEvent, type ReactNode } from 'react';
import { api, patch, post, type ApiError } from './api';
import { Menu } from './controls';
import { mergeSearch, navigate, useSearch } from './route';
import { parseView, viewToSearch, type FilterField } from './viewstate';
import './pm-views.css';

export type SavedView = { id: string; name: string; project_id: string | null; project_name: string | null; query: string;
  can_edit: boolean; updated_at?: string | null };

const TASKS = '/tasks';
export const NAME_MAX = 60; // engine/cc_engine/domain/views.py NAME_MAX
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SET_FIELDS: (FilterField | 'collapsed')[] = ['project_id', 'state', 'priority', 'agent_id', 'milestone_id', 'collapsed'];

// ------------------------------------------------------------------ rules (pure)
const fixed = (id: string, name: string, query: string): SavedView => ({ id, name, project_id: null, project_name: null, query, can_edit: false });
/** PM-4 「內建 view」: not in the database, cannot be renamed or deleted. 最近完成 uses the default sort (最近更新). */
export const BUILTIN_VIEWS: SavedView[] = [
  fixed('builtin-active', '進行中', 'state=LEASED&state=RUNNING&state=REVIEW_QUEUED&state=REVIEWING&state=VALIDATION_QUEUED&state=VALIDATING&state=MERGE_PENDING'),
  fixed('builtin-attention', '需要處理', 'state=NEEDS_ATTENTION&state=FAILED'),
  fixed('builtin-hold', '等待放行', 'state=HOLD'),
  fixed('builtin-merge', '等待合併', 'state=MERGE_PENDING'),
  fixed('builtin-done', '最近完成', 'state=DONE'),
];
const isBuiltin = (v: SavedView): boolean => BUILTIN_VIEWS.some((b) => b.id === v.id);
export type ViewKind = 'builtin' | 'mine' | 'shared';
export const kindOf = (v: SavedView): ViewKind => (isBuiltin(v) ? 'builtin' : v.project_id ? 'shared' : 'mine');

/** The view named in the address, or null. */
export const viewIdOf = (search: string): string | null => new URLSearchParams(search).get('view') || null;

/** The screen an address describes, in one spelling: `view` and unknown keys dropped, defaults not written, keys and the
 *  values of each field in order. Two addresses show the same screen exactly when this is equal. */
export function conditionsOf(search: string): string {
  const v = parseView(search);
  for (const f of SET_FIELDS) v[f] = [...v[f]].sort();
  return viewToSearch(v);
}

/** What a view stores, as `conditionsOf`. A shared view is always applied to its own project (its query never names one). */
export function viewConditions(v: SavedView): string {
  return conditionsOf(v.project_id ? mergeSearch(v.query, { project_id: [v.project_id] }) : v.query);
}

/** Where a click on the view goes: its whole conditions plus `view=<id>`. */
export function viewHref(v: SavedView): string {
  return `${TASKS}?${mergeSearch(viewConditions(v), { view: v.id })}`;
}

/** 「複製連結」: only the id, so the link keeps following the view when its conditions are updated later. */
export const shortLink = (v: SavedView, origin: string): string => `${origin}${TASKS}?view=${encodeURIComponent(v.id)}`;

/** 「已修改」: the address shows another screen than the view stores. */
export const isModified = (search: string, v: SavedView): boolean => conditionsOf(search) !== viewConditions(v);

export type Resolution =
  | { kind: 'none' }                                            // no view in the address
  | { kind: 'loading' }                                         // the saved views are not read yet
  | { kind: 'active'; view: SavedView; modified: boolean }      // the screen is the address; the view is where it came from
  | { kind: 'expand'; view: SavedView; url: string }            // a short link: replace it by the view's whole address
  | { kind: 'detach'; url: string }                             // every condition was cleared while on the view
  | { kind: 'missing' };                                        // 「這個檢視已不存在」

/** What the address means for the views (PM4-R13). `views` is undefined until GET /views has answered; `prev` is the address
 *  this page showed just before (null on arrival).
 *  - `view=<id>` alone takes the view's conditions (`expand`);
 *  - with any condition the address is the screen and the view is only compared with it (`active`, `modified`);
 *  - `view=<id>` alone right after the same view with conditions is the user removing the last one, not a short link: the
 *    address stays the truth, so `view` is dropped and the default screen stays (`detach`). */
export function resolveView(search: string, views: SavedView[] | undefined, prev: string | null = null): Resolution {
  const id = viewIdOf(search);
  if (id === null) return { kind: 'none' };
  const builtin = BUILTIN_VIEWS.find((v) => v.id === id);
  if (!builtin && !UUID.test(id)) return { kind: 'missing' };
  if (!builtin && views === undefined) return { kind: 'loading' };
  const view = builtin ?? views?.find((v) => v.id === id);
  if (!view) return { kind: 'missing' };
  const now = conditionsOf(search);
  const stored = viewConditions(view);
  if (now === '' && stored !== '') {
    const cleared = prev !== null && viewIdOf(prev) === id && conditionsOf(prev) !== '';
    return cleared ? { kind: 'detach', url: TASKS } : { kind: 'expand', view, url: viewHref(view) };
  }
  return { kind: 'active', view, modified: now !== stored };
}

/** The `query` to store for the screen in the address: only keys the server accepts; a shared view carries no project. */
export function queryToSave(search: string, projectId: string | null): string {
  const q = conditionsOf(search);
  return projectId ? mergeSearch(q, { project_id: null }) : q;
}

/** The save dialog explains 「共用的檢視只會顯示這個專案的任務」 when the current filter names another project. */
export function sharedNote(search: string, projectId: string | null): boolean {
  return projectId !== null && parseView(search).project_id.some((p) => p !== projectId);
}

/** 1–60 characters after trimming, counted like the server does (code points). */
export function nameProblem(name: string): 'empty' | 'long' | null {
  const n = [...name.trim()].length;
  return n === 0 ? 'empty' : n > NAME_MAX ? 'long' : null;
}

export function saveErrorText(e: ApiError): string {
  if (e.status === 0) return 'Engine 目前無法連線，沒有儲存。請稍後再試。';
  if (e.status === 400 || e.status === 409) return e.message; // the server's own sentence (limits, length)
  if (e.status === 403) return '只有專案的 owner 可以建立或修改共用的檢視。';
  if (e.status === 404) return '這個檢視或專案已不存在，或你已經沒有權限。';
  return `沒有儲存（${e.code}）。請再試一次。`;
}

export type ViewAction = 'rename' | 'copy' | 'delete';
/** The 「⋯」 menu of one view. Built-in views and shared views of a project I do not own can only be linked to. */
export const menuActions = (v: SavedView): ViewAction[] => (v.can_edit && !isBuiltin(v) ? ['rename', 'copy', 'delete'] : ['copy']);
const ACTION_LABEL: Record<ViewAction, string> = { rename: '重新命名', copy: '複製連結', delete: '刪除' };
const ACTION_TESTID: Record<ViewAction, string> = { rename: 'view-rename', copy: 'view-copy-link', delete: 'view-delete' };

// ------------------------------------------------------------------ the saved views, read once for both components
type Snapshot = { items?: SavedView[]; error?: ApiError };
const REFRESH_MS = 30_000;
let snapshot: Snapshot = {};
let reads = 0; // only the newest read may answer
let timer: number | undefined;
const listeners = new Set<() => void>();
const publish = (next: Snapshot) => { snapshot = next; listeners.forEach((f) => f()); };

/** Read GET /views now. Resolves to the list, or undefined when the read failed (what was read before is kept, except
 *  after a refusal). */
async function reloadViews(): Promise<SavedView[] | undefined> {
  const mine = ++reads;
  try {
    const d = await api<{ items: SavedView[] }>('/views');
    if (mine === reads) publish({ items: d.items });
    return d.items;
  } catch (e) {
    const error = e as ApiError;
    if (mine === reads) publish({ items: [401, 403, 404].includes(error.status) ? undefined : snapshot.items, error });
    return undefined;
  }
}

/** Show the result of a write at once (the address may name the new view before the next read), then read again. */
function applyChange(change: (items: SavedView[]) => SavedView[]): void {
  reads += 1;
  publish({ items: change(snapshot.items ?? []) });
  void reloadViews();
}
const upsert = (v: SavedView) => applyChange((items) => (items.some((x) => x.id === v.id) ? items.map((x) => (x.id === v.id ? v : x)) : [...items, v]));

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  if (listeners.size === 1) {
    void reloadViews();
    timer = window.setInterval(() => { void reloadViews(); }, REFRESH_MS);
  }
  return () => {
    listeners.delete(onChange);
    if (listeners.size > 0) return;
    window.clearInterval(timer);
    reads += 1;
    snapshot = {}; // the next visit (maybe another account) starts from nothing
  };
}
const useViews = (): Snapshot => useSyncExternalStore(subscribe, () => snapshot);

// ------------------------------------------------------------------ pieces without state
const SECTIONS: { key: ViewKind; label: string }[] = [{ key: 'builtin', label: '內建' }, { key: 'mine', label: '我的' }, { key: 'shared', label: '專案共用' }];

function ViewItem({ view: v, active, modified, go, onAction }: { view: SavedView; active: boolean; modified: boolean; go: (p: string) => void;
  onAction: (v: SavedView, a: ViewAction) => void }) {
  const to = viewHref(v);
  const open = (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; // new tab / new window stay the browser's
    e.preventDefault();
    go(to);
  };
  return (
    <li className={`pv-item${active ? ' on' : ''}`} data-testid="view-item" data-view-id={v.id} data-kind={kindOf(v)} data-active={active}>
      <a className="pv-link" href={to} data-testid="view-link" aria-current={active ? 'page' : undefined} title={v.project_name ? `${v.name}（${v.project_name}）` : v.name}
        onClick={open}>
        <span className="pv-name">{v.name}</span>
        {v.project_name && <span className="pv-project" data-testid="view-project">{v.project_name}</span>}
        {active && modified && <span className="pv-tag" data-testid="view-item-modified">已修改</span>}
      </a>
      <Menu testid="view-menu" title={`「${v.name}」的選項`} label={<><span aria-hidden="true">⋯</span><span className="pv-sr">「{v.name}」的選項</span></>}>
        {(close) => (
          <ul className="pm-menu-list">
            {menuActions(v).map((a) => (
              <li key={a}>
                <button type="button" className={`pm-menu-item${a === 'delete' ? ' pv-danger' : ''}`} data-testid={ACTION_TESTID[a]}
                  onClick={() => { close(); onAction(v, a); }}>{ACTION_LABEL[a]}</button>
              </li>
            ))}
          </ul>
        )}
      </Menu>
    </li>
  );
}

/** The three sections. `views` is what GET /views returned (undefined: not read); the built-in views need no server. */
export function ViewList({ views, status, activeId, modified, go, onAction, onRetry }: { views: SavedView[] | undefined;
  status: 'loading' | 'ready' | 'error'; activeId: string | null; modified: boolean; go: (p: string) => void;
  onAction: (v: SavedView, a: ViewAction) => void; onRetry: () => void }) {
  const saved = views ?? [];
  const rows: Record<ViewKind, SavedView[]> = { builtin: BUILTIN_VIEWS, mine: saved.filter((v) => kindOf(v) === 'mine'),
    shared: saved.filter((v) => kindOf(v) === 'shared') };
  return (
    <>
      {SECTIONS.filter((s) => s.key !== 'shared' || rows.shared.length > 0).map((s) => (
        <section key={s.key} className="pv-section" data-testid="view-section" data-section={s.key} aria-label={`${s.label}的檢視`}>
          <h3 className="pv-heading">{s.label}</h3>
          {s.key === 'mine' && views === undefined && status === 'loading' && <p className="pv-note muted" data-testid="views-loading">載入中…</p>}
          {s.key === 'mine' && views === undefined && status === 'error' && (
            <p className="pv-note pv-error" role="alert" data-testid="views-error">
              <span>儲存的檢視載入失敗。</span>
              <button type="button" className="link" data-testid="views-error-retry" onClick={onRetry}>重試</button>
            </p>
          )}
          {s.key === 'mine' && views !== undefined && rows.mine.length === 0 && (
            <p className="pv-note muted" data-testid="views-empty">還沒有儲存的檢視。設定篩選後按右上的「儲存檢視」。</p>
          )}
          {rows[s.key].length > 0 && (
            <ul className="pv-list">
              {rows[s.key].map((v) => <ViewItem key={v.id} view={v} active={v.id === activeId} modified={modified} go={go} onAction={onAction} />)}
            </ul>
          )}
        </section>
      ))}
    </>
  );
}

/** The buttons at the right of the toolbar. Nothing while it is not settled which view the address means. */
export function ActionsBar({ res, search, onSave, onUpdate, busy, error }: { res: Resolution; search: string; onSave: () => void;
  onUpdate: () => void; busy: boolean; error: string | null }) {
  const onView = res.kind === 'active' ? res.view : null;
  const modified = res.kind === 'active' && res.modified;
  const own = onView !== null && menuActions(onView).includes('rename');
  const canSave = res.kind === 'none' ? conditionsOf(search) !== '' : modified;
  if (!canSave && !error) return null;
  return (
    <span className="pv-actions" data-testid="view-actions">
      {modified && onView && (
        <span className="pv-current" data-testid="view-current" title={onView.name}>
          <span className="pv-current-name">{onView.name}</span>
          <span className="pv-tag" data-testid="view-modified">已修改</span>
        </span>
      )}
      {canSave && own && <button type="button" data-testid="view-update" disabled={busy} onClick={onUpdate}>{busy ? '更新中…' : '更新檢視'}</button>}
      {canSave && own && <button type="button" className="secondary" data-testid="view-save-as" disabled={busy} onClick={onSave}>另存新檢視</button>}
      {canSave && !own && <button type="button" className="secondary" data-testid="view-save" onClick={onSave}>儲存檢視</button>}
      {error && <span className="pv-inline-error" role="alert" data-testid="view-update-error">{error}</span>}
    </span>
  );
}

// ------------------------------------------------------------------ dialogs (native <dialog>: Esc closes, focus is trapped)
function Modal({ title, testid, onClose, children }: { title: string; testid: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  return (
    <dialog ref={ref} className="pv-dialog" aria-label={title} data-testid={testid}
      onCancel={(e) => { e.preventDefault(); onClose(); }}
      onKeyDown={(e) => e.stopPropagation() /* keys typed here are not the page's shortcuts */}
      onMouseDown={(e) => { if (e.target === ref.current) onClose(); } /* the backdrop */}>
      <div className="pv-dialog-body">
        <h3 className="pv-dialog-title">{title}</h3>
        {children}
      </div>
    </dialog>
  );
}

function NameField({ value, onChange, testid }: { value: string; onChange: (v: string) => void; testid: string }) {
  const problem = nameProblem(value);
  return (
    <label>
      <span>名稱</span>
      <input type="text" autoFocus required value={value} data-testid={testid} aria-invalid={problem === 'long'}
        onChange={(e) => onChange(e.target.value)} onFocus={(e) => e.currentTarget.select()} />
      {problem === 'long' && <span className="pv-field-error" data-testid="view-name-error">名稱最多 {NAME_MAX} 個字。</span>}
    </label>
  );
}

type OwnedProject = { id: string; name: string };
/** The projects I own, for 「共用給專案」. `/me` says whether there is any, so most people never load the dashboard here. */
async function ownedProjects(): Promise<OwnedProject[]> {
  const me = await api<{ owns_projects?: boolean }>('/me');
  if (!me.owns_projects) return [];
  const d = await api<{ projects: { id: string; name: string; role: string }[] }>('/dashboard');
  return d.projects.filter((p) => p.role === 'owner').map((p) => ({ id: p.id, name: p.name }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'));
}

function SaveDialog({ search, onSaved, onClose }: { search: string; onSaved: (v: SavedView) => void; onClose: () => void }) {
  const [name, setName] = useState('');
  const [projectId, setProjectId] = useState('');
  const [owned, setOwned] = useState<OwnedProject[] | 'failed' | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    ownedProjects().then((p) => { if (alive) setOwned(p); }, () => { if (alive) setOwned('failed'); });
    return () => { alive = false; };
  }, []);
  const target = projectId || null;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || nameProblem(name) !== null) return;
    setBusy(true);
    setError(null);
    try {
      onSaved(await post<SavedView>('/views', { name: name.trim(), query: queryToSave(search, target), ...(target ? { project_id: target } : {}) }));
    } catch (err) {
      setError(saveErrorText(err as ApiError));
      setBusy(false);
    }
  };
  return (
    <Modal title="儲存檢視" testid="view-save-dialog" onClose={onClose}>
      <form className="pv-form" onSubmit={submit}>
        <NameField value={name} onChange={setName} testid="view-save-name" />
        {Array.isArray(owned) && owned.length > 0 && (
          <label>
            <span>共用給專案</span>
            <select value={projectId} data-testid="view-save-share" onChange={(e) => setProjectId(e.target.value)}>
              <option value="">只有我</option>
              {owned.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
        )}
        {owned === 'failed' && <p className="pv-note muted" data-testid="view-save-share-failed">專案清單載入失敗，這次只能存成自己的檢視。</p>}
        {target && (
          <p className="pv-note" data-testid="view-save-note">
            {sharedNote(search, target) ? '共用的檢視只會顯示這個專案的任務。' : '有這個專案權限的人都看得到這個檢視。'}
          </p>
        )}
        {error && <p className="pv-note pv-error" role="alert" data-testid="view-dialog-error">{error}</p>}
        <div className="pv-buttons">
          <button type="button" className="secondary" data-testid="view-save-cancel" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" data-testid="view-save-submit" disabled={busy || nameProblem(name) !== null}>{busy ? '儲存中…' : '儲存檢視'}</button>
        </div>
      </form>
    </Modal>
  );
}

function RenameDialog({ view, onDone, onClose }: { view: SavedView; onDone: (v: SavedView) => void; onClose: () => void }) {
  const [name, setName] = useState(view.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || nameProblem(name) !== null) return;
    if (name.trim() === view.name) { onClose(); return; }
    setBusy(true);
    setError(null);
    try {
      onDone(await patch<SavedView>(`/views/${view.id}`, { name: name.trim() }));
    } catch (err) {
      setError(saveErrorText(err as ApiError));
      setBusy(false);
    }
  };
  return (
    <Modal title="重新命名檢視" testid="view-rename-dialog" onClose={onClose}>
      <form className="pv-form" onSubmit={submit}>
        <NameField value={name} onChange={setName} testid="view-rename-name" />
        {error && <p className="pv-note pv-error" role="alert" data-testid="view-dialog-error">{error}</p>}
        <div className="pv-buttons">
          <button type="button" className="secondary" data-testid="view-rename-cancel" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" data-testid="view-rename-submit" disabled={busy || nameProblem(name) !== null}>{busy ? '儲存中…' : '重新命名'}</button>
        </div>
      </form>
    </Modal>
  );
}

function DeleteDialog({ view, onDone, onClose }: { view: SavedView; onDone: () => void; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await api<null>(`/views/${view.id}`, { method: 'DELETE' });
      onDone();
    } catch (err) {
      const e = err as ApiError;
      if (e.status === 404) { onDone(); return; } // someone else already deleted it: the result is what was asked for
      setError(e.status === 0 ? 'Engine 目前無法連線，沒有刪除。' : e.status === 403 ? '只有專案的 owner 可以刪除共用的檢視。' : `沒有刪除（${e.code}）。請再試一次。`);
      setBusy(false);
    }
  };
  return (
    <Modal title="刪除檢視" testid="view-delete-dialog" onClose={onClose}>
      <p className="pv-confirm" data-testid="view-delete-text">
        要刪除檢視「<strong>{view.name}</strong>」嗎？{view.project_id ? `「${view.project_name ?? '這個專案'}」的其他人也會看不到它。` : ''}任務不受影響，刪除後無法復原。
      </p>
      {error && <p className="pv-note pv-error" role="alert" data-testid="view-dialog-error">{error}</p>}
      <div className="pv-buttons">
        <button type="button" className="secondary" data-testid="view-delete-cancel" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className="pv-danger-btn" data-testid="view-delete-confirm" disabled={busy} onClick={remove}>{busy ? '刪除中…' : '刪除檢視'}</button>
      </div>
    </Modal>
  );
}

// ------------------------------------------------------------------ mounted components
const COLLAPSED_KEY = 'cc.pm.views.collapsed';
const readCollapsed = (): boolean => { try { return window.localStorage.getItem(COLLAPSED_KEY) === '1'; } catch { return false; } };

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch { /* no clipboard API on a plain-http origin: the old way below */ }
  try {
    const box = document.createElement('textarea');
    box.value = text;
    box.setAttribute('readonly', '');
    box.style.position = 'fixed';
    box.style.opacity = '0';
    document.body.appendChild(box);
    box.select();
    const ok = document.execCommand('copy');
    box.remove();
    return ok;
  } catch {
    return false;
  }
}

/** The address this page showed just before the current one (null on arrival). */
function usePrevious(searchKey: string): string | null {
  const seen = useRef<{ cur: string; prev: string | null }>({ cur: searchKey, prev: null });
  if (seen.current.cur !== searchKey) seen.current = { cur: searchKey, prev: seen.current.cur };
  return seen.current.prev;
}

export function ViewSidebar({ go }: { go: (p: string) => void }) {
  const [search] = useSearch();
  const searchKey = search.toString();
  const prev = usePrevious(searchKey);
  const { items, error } = useViews();
  const res = resolveView(searchKey, items, prev);
  const home = useRef(window.location.pathname); // this component only ever rewrites the address of the page it is on
  const here = () => window.location.pathname === home.current;

  const [collapsed, setCollapsed] = useState(readCollapsed);
  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    try { window.localStorage.setItem(COLLAPSED_KEY, next ? '1' : '0'); } catch { /* private mode: lasts for this visit */ }
  };
  const [dialog, setDialog] = useState<{ view: SavedView; action: 'rename' | 'delete' } | null>(null);
  const [copied, setCopied] = useState<{ id: string; link: string; ok: boolean } | null>(null);
  const [missing, setMissing] = useState(false);

  // a short link is completed, a cleared view is let go: both replace the entry, so 「上一頁」 does not land on it again
  const rewrite = res.kind === 'expand' || res.kind === 'detach' ? res.url : null;
  useEffect(() => {
    if (rewrite !== null && here()) navigate(rewrite, true);
  }, [rewrite]);
  // 「已不存在」 is only said after a read that started once this address was on screen (the list here may be older than the view)
  const gone = res.kind === 'missing' ? viewIdOf(searchKey) : null;
  useEffect(() => {
    if (gone === null) return;
    let alive = true;
    const leave = () => { if (alive && here()) { navigate(TASKS, true); setMissing(true); } };
    if (!UUID.test(gone)) { leave(); return; }
    void reloadViews().then((fresh) => { if (fresh && !fresh.some((v) => v.id === gone)) leave(); });
    return () => { alive = false; };
  }, [gone]);
  // the notice stays on the default screen it led to and goes away with the next thing the user does
  useEffect(() => {
    if (missing && searchKey !== '') setMissing(false);
  }, [missing, searchKey]);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(null), 4000);
    return () => window.clearTimeout(t);
  }, [copied]);

  const menuButton = (id: string) => document.querySelector<HTMLElement>(`[data-testid="view-item"][data-view-id="${id}"] [data-testid="view-menu"]`);
  const closeDialog = () => {
    const id = dialog?.view.id;
    setDialog(null);
    if (id) window.setTimeout(() => menuButton(id)?.focus(), 0); // back to the 「⋯」 that opened it
  };
  const onAction = (v: SavedView, a: ViewAction) => {
    if (a === 'copy') {
      const link = shortLink(v, window.location.origin);
      void copyText(link).then((ok) => setCopied({ id: v.id, link, ok }));
    } else setDialog({ view: v, action: a });
  };
  const activeId = res.kind === 'active' || res.kind === 'expand' ? res.view.id : null;
  const onDeleted = (v: SavedView) => {
    setDialog(null);
    // the screen stays; it is just no longer a view. The address first, so the deleted view is never looked up as 「已不存在」
    if (viewIdOf(window.location.search) === v.id && here()) {
      const rest = mergeSearch(window.location.search, { view: null });
      navigate(rest ? `${TASKS}?${rest}` : TASKS, true);
    }
    applyChange((list) => list.filter((x) => x.id !== v.id));
    window.setTimeout(() => document.querySelector<HTMLElement>('[data-testid="view-sidebar-toggle"]')?.focus(), 0);
  };

  const open = !collapsed || missing; // the notice must be readable
  return (
    <nav className={`pv-side${open ? '' : ' pv-collapsed'}`} aria-label="檢視" data-testid="view-sidebar" data-collapsed={!open}>
      <div className="pv-side-head">
        {open && <strong>檢視</strong>}
        <button type="button" className="pv-toggle" data-testid="view-sidebar-toggle" aria-expanded={open} aria-label={open ? '收合檢視清單' : '展開檢視清單'}
          title={open ? '收合檢視清單' : '展開檢視清單'} onClick={toggle}><span aria-hidden="true">{open ? '«' : '»'}</span></button>
      </div>
      {open && missing && (
        <p className="pv-note pv-missing" role="status" data-testid="view-missing">
          <span>這個檢視已不存在，已回到預設畫面。</span>
          <button type="button" className="link" data-testid="view-missing-dismiss" onClick={() => setMissing(false)}>知道了</button>
        </p>
      )}
      {open && (
        <ViewList views={items} status={items !== undefined ? 'ready' : error ? 'error' : 'loading'} activeId={activeId}
          modified={res.kind === 'active' && res.modified} go={go} onAction={onAction} onRetry={() => { void reloadViews(); }} />
      )}
      {open && copied && (
        <p className={`pv-note ${copied.ok ? 'pv-ok' : 'pv-error'}`} role="status" data-testid="view-copied" data-link={copied.link} data-ok={copied.ok}>
          {copied.ok ? '已複製連結。' : <>無法自動複製，請手動複製：<code className="pv-link-text">{copied.link}</code></>}
        </p>
      )}
      {dialog?.action === 'rename' && <RenameDialog view={dialog.view} onClose={closeDialog} onDone={(v) => { upsert(v); closeDialog(); }} />}
      {dialog?.action === 'delete' && <DeleteDialog view={dialog.view} onClose={closeDialog} onDone={() => onDeleted(dialog.view)} />}
    </nav>
  );
}

export function ViewActions({ go }: { go: (p: string) => void }) {
  const [search] = useSearch();
  const searchKey = search.toString();
  const { items } = useViews();
  const res = resolveView(searchKey, items);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ at: string; text: string } | null>(null);
  const error = failure && failure.at === searchKey ? failure.text : null; // it belongs to the screen that could not be stored
  const focusBack = () => window.setTimeout(() => document.querySelector<HTMLElement>('[data-testid="view-save"], [data-testid="view-save-as"]')?.focus(), 0);

  const update = async () => {
    if (res.kind !== 'active' || busy) return;
    const at = searchKey;
    setBusy(true);
    setFailure(null);
    try {
      const v = await patch<SavedView>(`/views/${res.view.id}`, { query: queryToSave(at, res.view.project_id) });
      upsert(v);
      // a shared view drops any other project from what was stored: show what the view now is
      if (window.location.search.replace(/^\?/, '') === at) navigate(viewHref(v), true);
    } catch (e) {
      setFailure({ at, text: saveErrorText(e as ApiError) });
    } finally {
      setBusy(false);
    }
  };
  const saved = (v: SavedView) => {
    setSaving(false);
    upsert(v);
    go(viewHref(v));
  };
  return (
    <>
      <ActionsBar res={res} search={searchKey} busy={busy} error={error} onSave={() => setSaving(true)} onUpdate={() => { void update(); }} />
      {saving && <SaveDialog search={searchKey} onSaved={saved} onClose={() => { setSaving(false); focusBack(); }} />}
    </>
  );
}
