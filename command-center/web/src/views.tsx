// PM-4 儲存的 view (ADR-0028 §5, docs/dev/PM-CONTRACT.md §4.1): the list of views at the left of the task page and the
// save buttons at the right of its toolbar. tasks.tsx mounts `ViewSidebar` and `ViewActions`; names and props are fixed.
//
// The address always carries the whole screen; `view=<id>` only says which view it came from. So the task page never needs
// to know what a view stores: a click here goes to `/tasks?<the view's conditions>&view=<id>`, and a short link that has
// only `view=<id>` is completed here (replace, no extra history entry). The rules are the pure functions in the first half
// of this file (tests/web-unit/views.spec.ts); the second half is the two mounted components.
import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent, type MouseEvent, type ReactNode } from 'react';
import { api, patch, post, type ApiError } from './api';
import { usePoll } from './common';
import { Menu } from './controls';
import { mergeSearch, NAV_EVENT, navigate, useSearch } from './route';
import { parseView, viewToSearch, type FilterField } from './viewstate';
import './pm-views.css';

export type SavedView = { id: string; name: string; project_id: string | null; project_name: string | null; query: string;
  can_edit: boolean; updated_at?: string | null };

const TASKS = '/tasks';
export const NAME_MAX = 60; // engine/cc_engine/domain/views.py NAME_MAX
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SET_FIELDS: (FilterField | 'collapsed')[] = ['project_id', 'state', 'priority', 'agent_id', 'milestone_id', 'collapsed'];
/** Every key that describes the screen (PM-CONTRACT §3.2: the keys a view may store). */
const CONDITION_KEYS = ['project_id', 'state', 'priority', 'agent_id', 'milestone_id', 'q', 'sort', 'group', 'layout', 'collapsed'];
/** What the address rules need of a view; the command menu's own shape fits too. */
export type ViewRef = { id: string; query: string; project_id?: string | null };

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

/** A short link: the address names a view and writes none of the screen's keys. This reads the address as it is written,
 *  not what it means: `view=<id>&layout=list` spells out a default and is a screen of its own (the default one). */
export function isShortLink(search: string): boolean {
  const p = new URLSearchParams(search);
  return !!p.get('view') && !CONDITION_KEYS.some((k) => p.getAll(k).some((v) => v !== ''));
}

/** What a view stores, as `conditionsOf`. A shared view is always applied to its own project (its query never names one). */
export function viewConditions(v: ViewRef): string {
  return conditionsOf(v.project_id ? mergeSearch(v.query, { project_id: [v.project_id] }) : v.query);
}

/** The default screen written out, so that an address on a view is never a short link by accident. */
const DEFAULT_SCREEN = 'layout=list';

/** The address of a view, for every place that links to one (this sidebar, the command menu): its whole conditions plus
 *  `view=<id>`. A view that stores the default screen writes one default out: `view=<id>` alone always means 「take the
 *  view's conditions」 and is always replaced, so whoever waits for a short link to be completed never waits in vain. */
export function viewUrl(v: ViewRef): string {
  return `${TASKS}?${mergeSearch(viewConditions(v) || DEFAULT_SCREEN, { view: v.id })}`;
}
/** The same function under its first name. */
export const viewHref = viewUrl;

/** 「複製連結」: only the id, so the link keeps following the view when its conditions are updated later. */
export const shortLink = (v: SavedView, origin: string): string => `${origin}${TASKS}?view=${encodeURIComponent(v.id)}`;

/** 「已修改」: the address shows another screen than the view stores. */
export const isModified = (search: string, v: SavedView): boolean => conditionsOf(search) !== viewConditions(v);

export type Resolution =
  | { kind: 'none' }                                            // no view in the address
  | { kind: 'loading' }                                         // the saved views are not read yet
  | { kind: 'active'; view: SavedView; modified: boolean }      // the screen is the address; the view is where it came from
  | { kind: 'expand'; view: SavedView; url: string }            // a short link: replace it by the view's whole address
  | { kind: 'keep'; view: SavedView; url: string }              // the last condition was removed while on the view
  | { kind: 'missing' };                                        // 「這個檢視已不存在」

/** What the address means for the views (PM4-R13). `views` is undefined until GET /views has answered; `prev` is the address
 *  this page showed just before (null on arrival).
 *  - `view=<id>` alone (`isShortLink`) takes the view's conditions (`expand`); it is always replaced by a written address;
 *  - with any condition written, also a default one, the address is the screen and the view is only compared with it
 *    (`active`, `modified`);
 *  - `view=<id>` alone right after the same view with conditions is the user removing the last one, not a short link. The
 *    view stays where the screen came from, so it can be updated to the default screen: a default is written out
 *    (`layout=list`), and reload, back and forward all read the same (`keep`). */
export function resolveView(search: string, views: SavedView[] | undefined, prev: string | null = null): Resolution {
  const id = viewIdOf(search);
  if (id === null) return { kind: 'none' };
  const builtin = BUILTIN_VIEWS.find((v) => v.id === id);
  if (!builtin && !UUID.test(id)) return { kind: 'missing' };
  if (!builtin && views === undefined) return { kind: 'loading' };
  const view = builtin ?? views?.find((v) => v.id === id);
  if (!view) return { kind: 'missing' };
  if (isShortLink(search)) {
    const cleared = prev !== null && viewIdOf(prev) === id && !isShortLink(prev);
    return cleared ? { kind: 'keep', view, url: `${TASKS}?${mergeSearch(DEFAULT_SCREEN, { view: id })}` }
      : { kind: 'expand', view, url: viewUrl(view) };
  }
  return { kind: 'active', view, modified: conditionsOf(search) !== viewConditions(view) };
}

/** What can be settled about the address before anything is read, i.e. during the first render: a built-in short link is
 *  completed, an id the server cannot know goes to the default screen with 「已不存在」. null: nothing to do (yet). */
export function arrivalRewrite(search: string): { url: string; missing: boolean } | null {
  const res = resolveView(search, undefined, null);
  if (res.kind === 'expand') return { url: res.url, missing: false };
  if (res.kind === 'missing') return { url: TASKS, missing: true };
  return null;
}

/** Is the page still showing the address a request was sent from? A late answer only moves the user when it is. */
export function stillAt(pathname: string, search: string, loc: { pathname: string; search: string }): boolean {
  return loc.pathname === pathname && new URLSearchParams(loc.search).toString() === new URLSearchParams(search).toString();
}

/** The sidebar is collapsed when the user said so; without a choice, only on a board in a window under 1280px (PM-3 R10:
 *  the six columns need the room). `stored` is the remembered choice: '1' collapsed, '0' expanded, anything else none. */
export function sidebarCollapsed(stored: string | null, layout: string, narrow: boolean): boolean {
  if (stored === '1' || stored === '0') return stored === '1';
  return layout === 'board' && narrow;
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
/** `seq` is the number of the read that `items` is the answer of (0: nothing read). */
export type Snapshot = { items?: SavedView[]; error?: ApiError; seq: number };
export const VIEWS_POLL_MS = 5000; // the same rate as every other list (README UX 規則 7)

/** The snapshot after read number `seq` answered. A read that failed keeps what was read before (the shell's warning says
 *  it may be out of date); a refusal keeps nothing. */
export function afterRead(prev: Snapshot, seq: number, result: SavedView[] | ApiError): Snapshot {
  if (Array.isArray(result)) return { items: result, seq };
  if ([401, 403, 404].includes(result.status)) return { error: result, seq: 0 };
  return { items: prev.items, seq: prev.seq, error: result };
}

/** 「這個檢視已不存在」 is only true when a read that started once the address named the view (`since`, a read number)
 *  succeeded and does not have it: an older list may not know a newer view, and a failed read decides nothing. */
export function confirmedGone(id: string, snap: Snapshot, since: number): boolean {
  return snap.items !== undefined && snap.seq >= since && !snap.items.some((v) => v.id === id);
}

const EMPTY: Snapshot = { seq: 0 };
let snapshot: Snapshot = EMPTY;
let reads = 0; // reads started so far; only the newest may answer
const idle = () => undefined;
let refresh: () => void = idle; // read again now: the sidebar's poll, while it is mounted
const listeners = new Set<() => void>();
const publish = (next: Snapshot) => { snapshot = next; listeners.forEach((f) => f()); };

/** One GET /views. It is the `fn` of the sidebar's `usePoll` — the only reader — so a refresh that fails shows the shell's
 *  shared warning like every other list; the answer reaches both components through the snapshot. */
async function readViews(): Promise<SavedView[]> {
  const mine = ++reads;
  try {
    const d = await api<{ items: SavedView[] }>('/views');
    if (mine === reads) publish(afterRead(snapshot, mine, d.items));
    return d.items;
  } catch (e) {
    if (mine === reads) publish(afterRead(snapshot, mine, e as ApiError));
    throw e;
  }
}

/** Show the result of a write at once (the address may name the new view before the next read), then read again. */
function applyChange(change: (items: SavedView[]) => SavedView[]): void {
  if (listeners.size === 0) return; // the page was left while the request was on its way: the next visit reads anyway
  reads += 1; // a read on its way is older than this write
  publish({ items: change(snapshot.items ?? []), seq: snapshot.seq });
  refresh();
}
const upsert = (v: SavedView) => applyChange((items) => (items.some((x) => x.id === v.id) ? items.map((x) => (x.id === v.id ? v : x)) : [...items, v]));

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => { listeners.delete(onChange); };
}
const getSnapshot = () => snapshot;
const useViews = (): Snapshot => useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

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
/** `locked`: a request is on its way. Esc, the backdrop and 取消 do nothing until it has answered, so its answer can never
 *  land on another dialog that was opened meanwhile. */
function Modal({ title, testid, onClose, locked = false, children }: { title: string; testid: string; onClose: () => void; locked?: boolean;
  children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  const ask = () => { if (!locked) onClose(); };
  return (
    <dialog ref={ref} className="pv-dialog" aria-label={title} aria-busy={locked} data-testid={testid} data-locked={locked}
      onCancel={(e) => { e.preventDefault(); ask(); }}
      // a browser may close a dialog whose cancel was refused twice in a row: while it is rendered it is still wanted
      onClose={() => { const d = ref.current; if (d && d.isConnected && !d.open) d.showModal(); }}
      onKeyDown={(e) => {
        e.stopPropagation(); // keys typed here are not the page's shortcuts
        if (locked && e.key === 'Escape') e.preventDefault();
      }}
      onMouseDown={(e) => { if (e.target === ref.current) ask(); } /* the backdrop */}>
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

/** 「共用給專案」 in its states: being read, could not be read (retry in place: the name typed so far and saving for myself
 *  stay), owner of nothing (no drop-down: PM-4 畫面), or the choice. */
export function ShareField({ owned, value, onChange, onRetry }: { owned: OwnedProject[] | 'failed' | undefined; value: string;
  onChange: (projectId: string) => void; onRetry: () => void }) {
  if (owned === undefined) return <p className="pv-note muted" role="status" data-testid="view-save-share-loading">正在讀取可以共用的專案…</p>;
  if (owned === 'failed') {
    return (
      <p className="pv-note" data-testid="view-save-share-failed">
        <span>可以共用的專案載入失敗，現在只能存成自己的檢視。</span>
        <button type="button" className="link" data-testid="view-save-share-retry" onClick={onRetry}>重試</button>
      </p>
    );
  }
  if (owned.length === 0) return null;
  return (
    <label>
      <span>共用給專案</span>
      <select value={value} data-testid="view-save-share" onChange={(e) => onChange(e.target.value)}>
        <option value="">只有我</option>
        {owned.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
    </label>
  );
}

function SaveDialog({ search, onSaved, onClose }: { search: string; onSaved: (v: SavedView, at: string) => void; onClose: () => void }) {
  const [name, setName] = useState('');
  const [projectId, setProjectId] = useState('');
  const [owned, setOwned] = useState<OwnedProject[] | 'failed' | undefined>(undefined);
  const [tries, setTries] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setOwned(undefined);
    ownedProjects().then((p) => { if (alive) setOwned(p); }, () => { if (alive) setOwned('failed'); });
    return () => { alive = false; };
  }, [tries]);
  const target = Array.isArray(owned) && owned.some((p) => p.id === projectId) ? projectId : null;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || nameProblem(name) !== null) return;
    setBusy(true);
    setError(null);
    try {
      onSaved(await post<SavedView>('/views', { name: name.trim(), query: queryToSave(search, target), ...(target ? { project_id: target } : {}) }), search);
    } catch (err) {
      setError(saveErrorText(err as ApiError));
      setBusy(false);
    }
  };
  return (
    <Modal title="儲存檢視" testid="view-save-dialog" onClose={onClose} locked={busy}>
      <form className="pv-form" onSubmit={submit}>
        <NameField value={name} onChange={setName} testid="view-save-name" />
        <ShareField owned={owned} value={target ?? ''} onChange={setProjectId} onRetry={() => setTries((n) => n + 1)} />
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
    <Modal title="重新命名檢視" testid="view-rename-dialog" onClose={onClose} locked={busy}>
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
    if (busy) return;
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
    <Modal title="刪除檢視" testid="view-delete-dialog" onClose={onClose} locked={busy}>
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
const readChoice = (): string | null => { try { return window.localStorage.getItem(COLLAPSED_KEY); } catch { return null; } };

/** Under 1280px the board's six columns need the sidebar's room (PM-3 R10). */
const NARROW = '(max-width: 1279.98px)';
const hasMedia = () => typeof window.matchMedia === 'function';
const isNarrow = (): boolean => hasMedia() && window.matchMedia(NARROW).matches;
function subscribeNarrow(onChange: () => void): () => void {
  if (!hasMedia()) return idle;
  const m = window.matchMedia(NARROW);
  m.addEventListener('change', onChange);
  return () => m.removeEventListener('change', onChange);
}

/** An address settled while rendering (`arrivalRewrite`) is marked on its history entry until the page has been told:
 *  rendering twice (StrictMode) finds the mark instead of rewriting again, and the mark goes with the entry. */
const ARRIVAL = 'ccViewArrival';
function arrival(): { missing: boolean } | null {
  const state = window.history.state as Record<string, unknown> | null;
  const mark = state && typeof state === 'object' ? state[ARRIVAL] : null;
  return mark && typeof mark === 'object' ? (mark as { missing: boolean }) : null;
}
/** Called while the sidebar renders for the first time. The task page (its parent) and the buttons (rendered after it) read
 *  the address in their own first render: the buttons then already see the whole conditions, and the parent — which read
 *  before — is told by `tellArrival` as soon as everything listens. Without this the rewrite happened in the first effect,
 *  before the parent listened, and the list kept showing the default screen under a built-in view's address. */
function settleArrival(): void {
  const fix = arrivalRewrite(window.location.search);
  if (fix) window.history.replaceState({ [ARRIVAL]: { missing: fix.missing } }, '', fix.url);
}
/** In the first effect: effects of children run before their parents', so the event waits for the end of this pass. */
function tellArrival(): void {
  if (!arrival()) return;
  window.history.replaceState(null, '', window.location.href);
  queueMicrotask(() => window.dispatchEvent(new Event(NAV_EVENT)));
}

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
  const settled = useRef(false);
  if (!settled.current) { settled.current = true; settleArrival(); } // before anything below reads the address
  const [search] = useSearch();
  const searchKey = search.toString();
  const prev = usePrevious(searchKey);
  const snap = useViews();
  const { items, error } = snap;
  const res = resolveView(searchKey, items, prev);
  const home = useRef(window.location.pathname); // this component only ever rewrites the address of the page it is on
  const here = () => window.location.pathname === home.current;
  useEffect(tellArrival, []);

  // the one reader of GET /views: every 5 s like the other lists, and a failed refresh shows the shell's shared warning
  const reloadNow = usePoll(readViews, VIEWS_POLL_MS, []).reload;
  useEffect(() => {
    refresh = reloadNow;
    return () => {
      refresh = idle;
      reads += 1;       // an answer still on its way belongs to the visit that ended
      snapshot = EMPTY; // the next visit (maybe another account) starts from nothing
    };
  }, [reloadNow]);

  // collapsed: the user's own choice when there is one; otherwise only a board in a narrow window (PM-3 R10)
  const narrow = useSyncExternalStore(subscribeNarrow, isNarrow, isNarrow);
  const [choice, setChoice] = useState(readChoice);
  const collapsed = sidebarCollapsed(choice, parseView(searchKey).layout, narrow);
  const toggle = () => {
    const next = collapsed ? '0' : '1';
    setChoice(next);
    try { window.localStorage.setItem(COLLAPSED_KEY, next); } catch { /* private mode: lasts for this visit */ }
  };
  const [dialog, setDialog] = useState<{ view: SavedView; action: 'rename' | 'delete' } | null>(null);
  const [copied, setCopied] = useState<{ id: string; link: string; ok: boolean } | null>(null);
  const [missing, setMissing] = useState(() => arrival()?.missing ?? false);

  // a short link is completed, a view whose last condition was removed gets a default written out: both replace the entry,
  // so 「上一頁」 does not land on it again
  const rewrite = res.kind === 'expand' || res.kind === 'keep' ? res.url : null;
  useEffect(() => {
    if (rewrite !== null && here()) navigate(rewrite, true);
  }, [rewrite]);
  // 「已不存在」 is only said after a read that started once this address was on screen succeeded without the view (the list
  // here may be older than the view). The reads are numbered; a read that fails decides nothing and the next refresh that
  // succeeds does, so a short outage never leaves a dead link on screen for good.
  const viewId = viewIdOf(searchKey);
  const watch = useRef<{ id: string | null; since: number; asked: boolean }>({ id: null, since: 0, asked: false });
  if (watch.current.id !== viewId) watch.current = { id: viewId, since: reads + 1, asked: false };
  const gone = res.kind === 'missing' ? viewId : null;
  const confirmed = gone !== null && (!UUID.test(gone) || confirmedGone(gone, snap, watch.current.since));
  useEffect(() => {
    if (gone === null) return;
    if (confirmed) {
      if (here()) { navigate(TASKS, true); setMissing(true); }
    } else if (reads < watch.current.since && !watch.current.asked) {
      watch.current.asked = true; // no read has started since the address named this view: start one now
      refresh();
    }
  }, [gone, confirmed]);
  const unsure = gone !== null && !confirmed && error !== undefined; // the confirming read failed: say so, offer to retry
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

  const open = !collapsed || missing || unsure; // a notice must be readable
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
      {open && unsure && (
        <p className="pv-note pv-missing" role="status" data-testid="view-check-failed">
          <span>無法確認網址上的檢視是否還在（讀取失敗），畫面先照網址的條件顯示。</span>
          <button type="button" className="link" data-testid="view-check-retry" onClick={() => refresh()}>重試</button>
        </p>
      )}
      {open && (
        <ViewList views={items} status={items !== undefined ? 'ready' : error ? 'error' : 'loading'} activeId={activeId}
          modified={res.kind === 'active' && res.modified} go={go} onAction={onAction} onRetry={() => refresh()} />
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
  const home = useRef(window.location.pathname);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  /** An answer may move the user only while this is mounted and the page still shows the address it was sent from. */
  const mayFollow = (at: string) => mounted.current && stillAt(home.current, at, window.location);

  const update = async () => {
    if (res.kind !== 'active' || busy) return;
    const at = searchKey;
    setBusy(true);
    setFailure(null);
    try {
      const v = await patch<SavedView>(`/views/${res.view.id}`, { query: queryToSave(at, res.view.project_id) });
      upsert(v);
      // a shared view drops any other project from what was stored: show what the view now is
      if (mayFollow(at)) navigate(viewUrl(v), true);
    } catch (e) {
      setFailure({ at, text: saveErrorText(e as ApiError) });
    } finally {
      setBusy(false);
    }
  };
  const saved = (v: SavedView, at: string) => {
    setSaving(false);
    upsert(v); // the list is right either way
    if (!mayFollow(at)) return;
    go(viewUrl(v));
    // the button that opened the dialog is gone (nothing is modified now): the keyboard goes on from the new view
    window.setTimeout(() => (document.querySelector<HTMLElement>(`[data-testid="view-item"][data-view-id="${v.id}"] [data-testid="view-link"]`)
      ?? document.querySelector<HTMLElement>('[data-testid="view-sidebar-toggle"]'))?.focus(), 0);
  };
  return (
    <>
      <ActionsBar res={res} search={searchKey} busy={busy} error={error} onSave={() => setSaving(true)} onUpdate={() => { void update(); }} />
      {saving && <SaveDialog search={searchKey} onSaved={saved} onClose={() => { setSaving(false); focusBack(); }} />}
    </>
  );
}
