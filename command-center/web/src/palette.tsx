// PM-8 指令選單 (Ctrl/Cmd+K)、「搜尋」按鈕、快捷鍵說明 (?) (ADR-0028 §9). Go-to only: nothing here changes data.
// Native <dialog> (showModal): the page behind is inert, Esc closes, and the focus goes back where it was. The search waits
// 200 ms after typing; pages come from PAGES (one table, filtered by the user's roles), projects and saved views are read once
// per opening, tasks are searched on the server (PM-1 `q`, at most 8). Each source keeps its own loading / failed state: 「找不到」
// only when every source has answered (paletteStatus), and the chosen item is kept by id while late results arrive (activeIndex).
// The pure parts are exported for tests/web-unit.
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode,
  type RefObject } from 'react';
import { api } from './api';
import { PROJECT_TABS, STATE_LABEL } from './common';
import { readAllProjects } from './duration';
import { globalShortcut, modKeyLabel, moveIndex, SHORTCUTS } from './hotkeys';
import './pm-palette.css';

// ------------------------------------------------------------------ pure parts

/** The shell's pages (the same order as the top menu). `role`: only users holding that system role may open it. */
export const PAGES: { path: string; label: string; role?: string }[] = [
  { path: '/', label: '總覽' }, { path: '/inbox', label: '收件匣' }, { path: '/tasks', label: '任務' }, { path: '/projects', label: '專案' },
  { path: '/agents', label: 'Agent 群組' }, { path: '/insights', label: 'Insights' }, { path: '/tests', label: '測試中心' },
  { path: '/settings/repos', label: 'Repo 設定', role: 'repo_admin' },
];

/** The pages this user may open. `roles` null = not read yet: role-gated pages stay hidden until they are known. */
export function visiblePages(roles: string[] | null): typeof PAGES {
  return PAGES.filter((p) => !p.role || (roles ?? []).includes(p.role));
}

export type PaletteItem = { id: string; kind: 'page' | 'project' | 'tab' | 'task' | 'view'; label: string; hint?: string; href: string;
  state?: string; projectId?: string };
export type PaletteSection = { key: 'pages' | 'projects' | 'tasks' | 'views'; title: string; items: PaletteItem[] };
type ProjectLike = { id: string; name: string };
type TaskLike = { id: string; title: string; state: string; project_name?: string | null };
type ViewLike = { id: string; name: string; query: string; project_name?: string | null };

export const MAX_TASKS = 8;

/** The address of a saved view (views.tsx rule, PM-CONTRACT §4.1): `view=<id>` first, then the saved query. */
export function viewHref(v: { id: string; query: string }): string {
  return `/tasks?view=${encodeURIComponent(v.id)}${v.query ? `&${v.query}` : ''}`;
}

const contains = (text: string, q: string) => text.toLocaleLowerCase().includes(q.toLocaleLowerCase());
const same = (a: string, b: string) => a.trim().toLocaleLowerCase() === b.toLocaleLowerCase();
const exactFirst = <T extends ProjectLike>(ps: T[], q: string) => [...ps.filter((p) => same(p.name, q)), ...ps.filter((p) => !same(p.name, q))];

/** What the menu lists for the text `q` (「包含」 matching; the only ordering is that a project named exactly `q` comes first, so a
 *  full name is never buried under longer ones). Every matching project is listed (no cut). Nothing typed: the pages only.
 *  A list still being read (null) is left out; a section with nothing in it is dropped. */
export function paletteResults({ q, roles, projects, tasks, views }: { q: string; roles: string[] | null; projects: ProjectLike[] | null;
  tasks: TaskLike[] | null; views: ViewLike[] | null }): PaletteSection[] {
  const text = q.trim();
  const page = (p: (typeof PAGES)[number]): PaletteItem => ({ id: `page:${p.path}`, kind: 'page', label: p.label, href: p.path });
  if (!text) return [{ key: 'pages', title: '頁面', items: visiblePages(roles).map(page) }];
  const out: PaletteSection[] = [
    { key: 'pages', title: '頁面', items: visiblePages(roles).filter((p) => contains(p.label, text)).map(page) },
    { key: 'projects', title: '專案', items: exactFirst((projects ?? []).filter((p) => contains(p.name, text)), text).flatMap((p) => [
      { id: `project:${p.id}`, kind: 'project' as const, label: p.name, hint: '專案的任務', href: `/tasks?project_id=${encodeURIComponent(p.id)}`,
        projectId: p.id },
      ...PROJECT_TABS.map((t) => ({ id: `tab:${p.id}:${t.key}`, kind: 'tab' as const, label: t.label, hint: p.name,
        href: `/projects/${p.id}/${t.path}`, projectId: p.id })),
    ]) },
    { key: 'tasks', title: '任務', items: (tasks ?? []).slice(0, MAX_TASKS).map((t) => ({ id: `task:${t.id}`, kind: 'task' as const,
      label: t.title, hint: t.project_name ?? undefined, href: `/tasks/${t.id}`, state: t.state })) },
    { key: 'views', title: '儲存的檢視', items: (views ?? []).filter((v) => contains(v.name, text)).map((v) => ({ id: `view:${v.id}`,
      kind: 'view' as const, label: v.name, hint: v.project_name ?? '我的檢視', href: viewHref(v) })) },
  ];
  return out.filter((s) => s.items.length > 0);
}

/** The items in on-screen order (the ↑／↓ order). */
export function flatItems(sections: PaletteSection[]): PaletteItem[] {
  return sections.flatMap((s) => s.items);
}

/** The highlighted row. `activeId` is what the user chose with ↑／↓ or the mouse (null: nothing yet = the first row); it is kept
 *  by id, so a source answering late and inserting rows above it does not move the highlight (or Enter) to another item. */
export function activeIndex(items: { id: string }[], activeId: string | null): number {
  if (items.length === 0) return -1;
  const i = activeId === null ? 0 : items.findIndex((x) => x.id === activeId);
  return i >= 0 ? i : 0;
}

export type LoadState = 'loading' | 'ok' | 'failed';
export type SourceKey = 'roles' | 'projects' | 'tasks' | 'views';
export const SOURCE_LABEL: Record<SourceKey, string> = { roles: '可用的頁面', projects: '專案', tasks: '任務', views: '儲存的檢視' };
const SOURCES: SourceKey[] = ['roles', 'projects', 'tasks', 'views'];

/** The footer of the menu. Nothing typed: only the page list (roles) matters. Typed: all four sources. `loading` while any of them
 *  is still on its way; `failed` lists the ones that failed (shown with 重試); `empty` (「找不到符合的項目」) only when all have
 *  answered, none failed, and `count` (items on screen) is 0. */
export function paletteStatus(q: string, s: Record<SourceKey, LoadState>, count: number): { loading: boolean; empty: boolean; failed: SourceKey[] } {
  const typed = q.trim() !== '';
  const relevant = typed ? SOURCES : (['roles'] as SourceKey[]);
  const loading = typed && relevant.some((k) => s[k] === 'loading');
  const failed = relevant.filter((k) => s[k] === 'failed');
  return { loading, empty: typed && !loading && failed.length === 0 && count === 0, failed };
}

// ------------------------------------------------------------------ shared dialog

const OPEN_EVENT = 'cc:palette-open';
const SEARCH_DELAY_MS = 200;
const TABBABLE = 'input:not(:disabled), button:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

/** A modal native <dialog>, open while `open`. Esc (the dialog's own cancel) and `close()` both end in `onClose`.
 *  `opening` changes on every request to open, so a request made while React still thinks the dialog is open (the browser has
 *  already closed it on Esc but its `close` event, which the browser queues, has not arrived yet) still shows it; a `close`
 *  event that arrives after the dialog was shown again is stale and ignored.
 *  Tab cycles inside it: showModal makes the page inert, but Chromium would still send the focus out to the browser chrome. */
function Modal({ dref: ref, open, opening, onClose, label, testid, className, children }: { dref: RefObject<HTMLDialogElement | null>; open: boolean;
  opening: number; onClose: () => void; label: string; testid: string; className: string; children: ReactNode }) {
  useLayoutEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      (d.querySelector<HTMLElement>('[data-autofocus]') ?? d.querySelector<HTMLElement>(TABBABLE))?.focus();
    } else if (!open && d.open) d.close();
  }, [open, opening, ref]);
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDialogElement>) => {
    if (e.key !== 'Tab') return;
    const all = [...e.currentTarget.querySelectorAll<HTMLElement>(TABBABLE)].filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (all.length === 0) { e.preventDefault(); return; }
    const at = all.indexOf(document.activeElement as HTMLElement);
    if (e.shiftKey ? at <= 0 : at === all.length - 1) { e.preventDefault(); all[e.shiftKey ? all.length - 1 : 0].focus(); }
  };
  return (
    <dialog ref={ref} className={className} data-testid={testid} data-cc-dialog="" aria-label={label}
      onClose={(e) => { if (!e.currentTarget.open) onClose(); }} onKeyDown={onKeyDown}
      onClick={(e) => { if (e.target === e.currentTarget) e.currentTarget.close(); }}>
      {open && children}
    </dialog>
  );
}

// ------------------------------------------------------------------ the menu

type TaskHit = { id: string; title: string; state: string; project_name: string };
type View = ViewLike & { id: string };

type Load<T> = { state: LoadState; data: T | null };
const LOADING = { state: 'loading', data: null } as const;

/** One source, read once per opening with its own state; `reload()` reads it again (重試). */
function useSource<T>(read: () => Promise<T>): Load<T> & { reload: () => void } {
  const [load, setLoad] = useState<Load<T>>(LOADING);
  const [n, setN] = useState(0);
  useEffect(() => {
    let alive = true;
    setLoad(LOADING);
    read().then((data) => { if (alive) setLoad({ state: 'ok', data }); }, () => { if (alive) setLoad({ state: 'failed', data: null }); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [n]);
  const reload = useCallback(() => setN((x) => x + 1), []);
  return { ...load, reload };
}

function PaletteBody({ onPick }: { onPick: (href: string) => void }) {
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [activeId, setActiveId] = useState<string | null>(null);
  const roles = useSource(() => api<{ roles: string[] }>('/me').then((m) => m.roles));
  const projects = useSource(() => readAllProjects((p) => api<{ items: ProjectLike[]; next_cursor?: string | null }>(p)));
  const views = useSource(() => api<{ items: View[] }>('/views').then((b) => b.items));
  // the task search belongs to one text: a new text starts from 「loading」, so an earlier failure does not stick
  const [tasks, setTasks] = useState<Load<TaskHit[]>>({ state: 'ok', data: [] });
  const [taskAttempt, setTaskAttempt] = useState(0); // 重試
  const composing = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const listId = useId();

  useEffect(() => {
    if (!q) { setTasks({ state: 'ok', data: [] }); return; }
    let alive = true;
    setTasks(LOADING);
    api<{ items: TaskHit[] }>(`/tasks?${new URLSearchParams({ q: q.slice(0, 100), limit: String(MAX_TASKS) })}`)
      .then((b) => { if (alive) setTasks({ state: 'ok', data: b.items }); }, () => { if (alive) setTasks({ state: 'failed', data: null }); });
    return () => { alive = false; };
  }, [q, taskAttempt]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const search = (next: string) => { setQ(next); setActiveId(null); }; // a new text: the highlight starts at the top again
  const schedule = (next: string) => {
    window.clearTimeout(timer.current);
    if (composing.current) return;
    timer.current = window.setTimeout(() => search(next.trim()), SEARCH_DELAY_MS);
  };

  const sections = paletteResults({ q, roles: roles.data, projects: projects.data, tasks: tasks.data, views: views.data });
  const items = flatItems(sections);
  const at = activeIndex(items, activeId);
  const status = paletteStatus(q, { roles: roles.state, projects: projects.state, tasks: tasks.state, views: views.state }, items.length);
  const retry = () => { // only what failed is read again
    if (roles.state === 'failed') roles.reload();
    if (projects.state === 'failed') projects.reload();
    if (views.state === 'failed') views.reload();
    if (tasks.state === 'failed') setTaskAttempt((x) => x + 1);
  };
  const optionId = (i: number) => `${listId}-o${i}`;

  const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = moveIndex(at, items.length, e.key === 'ArrowDown' ? 1 : -1);
      if (next >= 0) setActiveId(items[next].id);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (q !== text.trim()) { // still waiting for the search: search now, and do not pick something the user has not seen
        window.clearTimeout(timer.current);
        search(text.trim());
        return;
      }
      if (at >= 0) onPick(items[at].href);
    }
  };
  useEffect(() => {
    if (at >= 0) document.getElementById(optionId(at))?.scrollIntoView({ block: 'nearest' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at, q]);

  let n = -1;
  return (
    <>
      <div className="palette-search">
        <span className="palette-icon" aria-hidden="true">⌕</span>
        <input data-autofocus="" data-testid="palette-input" type="text" role="combobox" aria-expanded="true" aria-controls={listId}
          aria-autocomplete="list" aria-activedescendant={at >= 0 ? optionId(at) : undefined} aria-label="搜尋頁面、專案、任務"
          placeholder="搜尋頁面、專案、任務、檢視…" maxLength={100} autoComplete="off" spellCheck={false} value={text}
          onChange={(e) => { setText(e.target.value); schedule(e.target.value); }} onKeyDown={onKeyDown}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={(e) => { composing.current = false; schedule(e.currentTarget.value); }} />
        <kbd className="palette-esc">Esc</kbd>
      </div>
      <div className="palette-results" id={listId} role="listbox" aria-label="搜尋結果">
        {sections.map((s) => (
          <div key={s.key} role="group" aria-labelledby={`${listId}-${s.key}`} data-testid="palette-section" data-section={s.key}>
            <div className="palette-section-title" id={`${listId}-${s.key}`} role="presentation">{s.title}</div>
            {s.items.map((it) => {
              n += 1;
              const i = n;
              return (
                <div key={it.id} id={optionId(i)} role="option" aria-selected={i === at} data-testid="palette-item" data-kind={it.kind}
                  data-id={it.id} data-href={it.href} data-project-id={it.projectId} data-state={it.state}
                  className={`palette-item${it.kind === 'tab' ? ' sub' : ''}${i === at ? ' on' : ''}`}
                  onMouseMove={() => { if (i !== at) setActiveId(it.id); }} onMouseDown={(e) => e.preventDefault()} onClick={() => onPick(it.href)}>
                  {it.state && <span className={`pill st-${it.state}`}>{STATE_LABEL[it.state] ?? it.state}</span>}
                  <span className="palette-label">{it.label}</span>
                  {it.hint && <span className="palette-hint muted">{it.hint}</span>}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      <div className="palette-foot" aria-live="polite">
        {status.loading && <span className="muted" data-testid="palette-loading">搜尋中…</span>}
        {status.empty && <span data-testid="palette-empty">找不到符合的項目</span>}
        {status.failed.length > 0 && (
          <span className="palette-failed" role="alert" data-testid="palette-error" data-failed={status.failed.join(' ')}>
            無法載入{status.failed.map((k) => SOURCE_LABEL[k]).join('、')}{items.length === 0 && !status.loading ? '，請重試或換個關鍵字' : ''}。
            <button type="button" className="link" data-testid="palette-retry" onClick={retry}>重試</button></span>
        )}
        <span className="palette-keys muted small" aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd> 移動　<kbd>Enter</kbd> 前往</span>
      </div>
    </>
  );
}

function ShortcutSheet() {
  const mod = modKeyLabel(typeof navigator === 'undefined' ? '' : navigator.platform);
  return (
    <>
      <div className="palette-sheet-head">
        <h2>快捷鍵</h2>
        <button type="button" className="link" data-autofocus="" data-testid="shortcut-close" onClick={(e) => e.currentTarget.closest('dialog')?.close()}>關閉</button>
      </div>
      <table className="palette-sheet">
        <tbody>
          {SHORTCUTS.map((s) => (
            <tr key={s.keys.join('+') + s.where} data-testid="shortcut-row">
              <td className="nobr">{s.keys.map((k, i) => <Fragment key={k}>{i > 0 && <span className="muted">{s.keys[0] === 'Ctrl' ? ' ' : '／'}</span>}
                <kbd>{k === 'Ctrl' && mod === '⌘' ? 'Ctrl／⌘' : k}</kbd></Fragment>)}</td>
              <td>{s.label}</td>
              <td className="muted small">{s.where}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted small">焦點在輸入框、文字區或下拉選單時，單鍵快捷鍵不會觸發。</p>
    </>
  );
}

/** Mounted once in the shell; renders nothing visible until opened (Ctrl/Cmd+K, `?`, or PaletteButton). */
export function Palette({ go }: { go: (p: string) => void }) {
  const [open, setOpen] = useState<'palette' | 'help' | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const picked = useRef(false);
  const [opening, setOpening] = useState(0); // a new number on every open: a fresh menu each time, and see Modal
  const openRef = useRef(open);
  openRef.current = open;
  const paletteRef = useRef<HTMLDialogElement>(null);
  const helpRef = useRef<HTMLDialogElement>(null);
  // what the browser shows, not React's state: after Esc the dialog is already closed before its `close` event reaches us
  const shown = useCallback((which?: 'palette' | 'help') => (which !== 'help' && !!paletteRef.current?.open)
    || (which !== 'palette' && !!helpRef.current?.open), []);

  const show = useCallback((which: 'palette' | 'help', from: Element | null) => {
    if (!shown()) opener.current = from instanceof HTMLElement ? from : null; // switching dialogs keeps the first opener
    picked.current = false;
    setOpening((n) => n + 1);
    setOpen(which);
  }, [shown]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const which = globalShortcut(e);
      if (!which) return;
      // another page's own dialog is open: its keys are its own
      if ([...document.querySelectorAll('dialog[open]')].some((d) => !d.hasAttribute('data-cc-dialog'))) return;
      e.preventDefault();
      if (which === 'palette' && shown('palette')) { setOpen(null); return; }
      if (which === 'help' && shown()) return;
      show(which, document.activeElement);
    };
    const onOpen = (e: Event) => show('palette', (e as CustomEvent<Element | null>).detail ?? document.activeElement);
    window.addEventListener('keydown', onKey);
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener(OPEN_EVENT, onOpen); };
  }, [show, shown]);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle('cc-modal-open', open !== null);
    return () => root.classList.remove('cc-modal-open');
  }, [open]);

  const onClose = (which: 'palette' | 'help') => () => {
    if (openRef.current !== null && openRef.current !== which) return; // closed because we switched to the other dialog
    setOpen(null);
    const back = opener.current;
    opener.current = null;
    if (!picked.current && back?.isConnected) back.focus();
  };
  const pick = (href: string) => {
    picked.current = true;
    setOpen(null);
    opener.current = null;
    go(href);
  };

  return (
    <>
      <Modal dref={paletteRef} open={open === 'palette'} opening={opening} onClose={onClose('palette')} label="指令選單" testid="palette"
        className="palette">
        <PaletteBody key={opening} onPick={pick} />
      </Modal>
      <Modal dref={helpRef} open={open === 'help'} opening={opening} onClose={onClose('help')} label="快捷鍵說明" testid="shortcut-help"
        className="palette palette-help">
        <ShortcutSheet />
      </Modal>
    </>
  );
}

/** 「搜尋　Ctrl K」 for the top bar (the integrator mounts it in App.tsx, PM-CONTRACT §4.1): opens the same menu. */
export function PaletteButton() {
  const mod = modKeyLabel(typeof navigator === 'undefined' ? '' : navigator.platform);
  return (
    <button type="button" className="palette-btn" data-testid="palette-button" aria-keyshortcuts="Control+K Meta+K" aria-haspopup="dialog"
      title={`開啟指令選單（${mod} K）`}
      onClick={(e) => window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: e.currentTarget }))}>
      <span aria-hidden="true">⌕</span>搜尋<kbd>{mod} K</kbd>
    </button>
  );
}
