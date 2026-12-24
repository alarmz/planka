// PM-8 指令選單 (Ctrl/Cmd+K)、「搜尋」按鈕、快捷鍵說明 (?) (ADR-0028 §9). Go-to only: nothing here changes data.
// Native <dialog> (showModal): the page behind is inert, Esc closes, and the focus goes back where it was. The search waits
// 200 ms after typing; pages come from PAGES (one table, filtered by the user's roles), projects and saved views are read once
// per opening, tasks are searched on the server (PM-1 `q`, at most 8). The pure parts are exported for tests/web-unit.
import { Fragment, useCallback, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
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

const MAX_PROJECTS = 5;
export const MAX_TASKS = 8;

/** The address of a saved view (views.tsx rule, PM-CONTRACT §4.1): `view=<id>` first, then the saved query. */
export function viewHref(v: { id: string; query: string }): string {
  return `/tasks?view=${encodeURIComponent(v.id)}${v.query ? `&${v.query}` : ''}`;
}

const contains = (text: string, q: string) => text.toLocaleLowerCase().includes(q.toLocaleLowerCase());

/** What the menu lists for the text `q` (「包含」 matching, no ranking). Nothing typed: the pages only. A list still being read
 *  (null) is left out; a section with nothing in it is dropped, so no section at all means 「找不到符合的項目」. */
export function paletteResults({ q, roles, projects, tasks, views }: { q: string; roles: string[] | null; projects: ProjectLike[] | null;
  tasks: TaskLike[] | null; views: ViewLike[] | null }): PaletteSection[] {
  const text = q.trim();
  const page = (p: (typeof PAGES)[number]): PaletteItem => ({ id: `page:${p.path}`, kind: 'page', label: p.label, href: p.path });
  if (!text) return [{ key: 'pages', title: '頁面', items: visiblePages(roles).map(page) }];
  const out: PaletteSection[] = [
    { key: 'pages', title: '頁面', items: visiblePages(roles).filter((p) => contains(p.label, text)).map(page) },
    { key: 'projects', title: '專案', items: (projects ?? []).filter((p) => contains(p.name, text)).slice(0, MAX_PROJECTS).flatMap((p) => [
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

// ------------------------------------------------------------------ shared dialog

const OPEN_EVENT = 'cc:palette-open';
const SEARCH_DELAY_MS = 200;
const TABBABLE = 'input:not(:disabled), button:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

/** A modal native <dialog>, open while `open`. Esc (the dialog's own cancel) and `close()` both end in `onClose`.
 *  Tab cycles inside it: showModal makes the page inert, but Chromium would still send the focus out to the browser chrome. */
function Modal({ open, onClose, label, testid, className, children }: { open: boolean; onClose: () => void; label: string; testid: string;
  className: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) {
      d.showModal();
      (d.querySelector<HTMLElement>('[data-autofocus]') ?? d.querySelector<HTMLElement>(TABBABLE))?.focus();
    } else if (!open && d.open) d.close();
  }, [open]);
  const onKeyDown = (e: ReactKeyboardEvent<HTMLDialogElement>) => {
    if (e.key !== 'Tab') return;
    const all = [...e.currentTarget.querySelectorAll<HTMLElement>(TABBABLE)].filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (all.length === 0) { e.preventDefault(); return; }
    const at = all.indexOf(document.activeElement as HTMLElement);
    if (e.shiftKey ? at <= 0 : at === all.length - 1) { e.preventDefault(); all[e.shiftKey ? all.length - 1 : 0].focus(); }
  };
  return (
    <dialog ref={ref} className={className} data-testid={testid} data-cc-dialog="" aria-label={label} onClose={onClose} onKeyDown={onKeyDown}
      onClick={(e) => { if (e.target === e.currentTarget) e.currentTarget.close(); }}>
      {open && children}
    </dialog>
  );
}

// ------------------------------------------------------------------ the menu

type TaskHit = { id: string; title: string; state: string; project_name: string };
type View = ViewLike & { id: string };

function PaletteBody({ onPick }: { onPick: (href: string) => void }) {
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const [roles, setRoles] = useState<string[] | null>(null);
  const [projects, setProjects] = useState<ProjectLike[] | null>(null);
  const [views, setViews] = useState<View[] | null>(null);
  const [tasks, setTasks] = useState<TaskHit[] | null>([]);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0); // 重試
  const composing = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  const listId = useId();

  useEffect(() => {
    let alive = true;
    api<{ roles: string[] }>('/me').then((m) => { if (alive) setRoles(m.roles); }, () => { if (alive) setRoles([]); });
    readAllProjects((p) => api<{ items: ProjectLike[]; next_cursor?: string | null }>(p))
      .then((items) => { if (alive) setProjects(items); }, () => { if (alive) { setProjects([]); setFailed(true); } });
    // saved views exist only once PM-4 is in: a failed read just leaves them out
    api<{ items: View[] }>('/views').then((b) => { if (alive) setViews(b.items); }, () => { if (alive) setViews([]); });
    return () => { alive = false; };
  }, [attempt]);

  useEffect(() => {
    if (!q) { setTasks([]); return; }
    let alive = true;
    setTasks(null);
    api<{ items: TaskHit[] }>(`/tasks?${new URLSearchParams({ q: q.slice(0, 100), limit: String(MAX_TASKS) })}`)
      .then((b) => { if (alive) setTasks(b.items); }, () => { if (alive) { setTasks([]); setFailed(true); } });
    return () => { alive = false; };
  }, [q, attempt]);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const schedule = (next: string) => {
    window.clearTimeout(timer.current);
    if (composing.current) return;
    timer.current = window.setTimeout(() => { setQ(next.trim()); setActive(0); }, SEARCH_DELAY_MS);
  };
  const retry = () => { setFailed(false); setAttempt((n) => n + 1); };

  const sections = paletteResults({ q, roles, projects, tasks, views });
  const items = flatItems(sections);
  const at = items.length === 0 ? -1 : Math.min(active, items.length - 1);
  const loading = !!q && (tasks === null || projects === null);
  const optionId = (i: number) => `${listId}-o${i}`;

  const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setActive(moveIndex(at, items.length, e.key === 'ArrowDown' ? 1 : -1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (q !== text.trim()) { // still waiting for the search: search now, and do not pick something the user has not seen
        window.clearTimeout(timer.current);
        setQ(text.trim());
        setActive(0);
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
                  onMouseMove={() => { if (i !== at) setActive(i); }} onMouseDown={(e) => e.preventDefault()} onClick={() => onPick(it.href)}>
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
        {loading && <span className="muted" data-testid="palette-loading">搜尋中…</span>}
        {!loading && q && items.length === 0 && <span data-testid="palette-empty">找不到符合的項目</span>}
        {failed && (
          <span className="palette-failed" role="alert" data-testid="palette-error">部分結果無法載入。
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
  const openRef = useRef(open);
  openRef.current = open;

  const show = useCallback((which: 'palette' | 'help', from: Element | null) => {
    if (!openRef.current) opener.current = from instanceof HTMLElement ? from : null; // switching dialogs keeps the first opener
    picked.current = false;
    setOpen(which);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const which = globalShortcut(e);
      if (!which) return;
      // another page's own dialog is open: its keys are its own
      if ([...document.querySelectorAll('dialog[open]')].some((d) => !d.hasAttribute('data-cc-dialog'))) return;
      e.preventDefault();
      if (which === 'palette' && openRef.current === 'palette') { setOpen(null); return; }
      if (which === 'help' && openRef.current) return;
      show(which, document.activeElement);
    };
    const onOpen = (e: Event) => show('palette', (e as CustomEvent<Element | null>).detail ?? document.activeElement);
    window.addEventListener('keydown', onKey);
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener(OPEN_EVENT, onOpen); };
  }, [show]);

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
      <Modal open={open === 'palette'} onClose={onClose('palette')} label="指令選單" testid="palette" className="palette">
        <PaletteBody onPick={pick} />
      </Modal>
      <Modal open={open === 'help'} onClose={onClose('help')} label="快捷鍵說明" testid="shortcut-help" className="palette palette-help">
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
