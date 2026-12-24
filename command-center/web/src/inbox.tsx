// PM-5: 收件匣 (ADR-0028 §6). "What is waiting for me?" - one list computed by the Engine (GET /me/inbox); nothing is stored
// here but which items I have read. The type filter lives in the URL (?type=), so reload, back and a pasted link agree.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { api, post, type ApiError } from './api';
import { fmt, usePoll } from './common';
import { NAV_EVENT, useSearch } from './route';
import './pm-inbox.css';

export type InboxItemType = 'question' | 'spec_approval' | 'task_approval' | 'merge_approval' | 'release' | 'attention';
export type InboxItem = { key: string; type: InboxItemType; title: string; project_id: string | null; project_name: string | null;
  task_id: string | null; since: string | null; unread: boolean; link: string };
export type Inbox = { items: InboxItem[]; unread_count: number };
type Filter = '' | 'question' | 'approval' | 'release' | 'attention';

const TYPE: Record<InboxItemType, { label: string; icon: string; tone: 'accent' | 'warn' | 'ok' | 'bad'; filter: Filter }> = {
  question: { label: '提問', icon: '?', tone: 'accent', filter: 'question' },
  spec_approval: { label: '核准規格', icon: '✓', tone: 'warn', filter: 'approval' },
  task_approval: { label: '核准任務', icon: '✓', tone: 'warn', filter: 'approval' },
  merge_approval: { label: '核准合併', icon: '✓', tone: 'warn', filter: 'approval' },
  release: { label: '放行', icon: '▶', tone: 'ok', filter: 'release' },
  attention: { label: '需要處理', icon: '!', tone: 'bad', filter: 'attention' },
};
const OTHER = { label: '其他', icon: '•', tone: 'accent', filter: '' } as const;
const FILTERS: { key: Filter; id: string; label: string }[] = [
  { key: '', id: 'all', label: '全部' }, { key: 'question', id: 'question', label: '提問' }, { key: 'approval', id: 'approval', label: '核准' },
  { key: 'release', id: 'release', label: '放行' }, { key: 'attention', id: 'attention', label: '需要處理' },
];
const POLL_MS = 5000;        // README UX rule 7: lists refresh with usePoll every 5 seconds
const BADGE_MS = 30000;      // PM-5: the menu number refreshes every 30 seconds
// The page and the menu number are two components fetching the same thing: the page tells the number when it knows better.
const CHANGED = 'cc:inbox-changed';   // I marked something: fetch again
const COUNTED = 'cc:inbox-unread';    // the page just loaded the whole inbox: detail = its unread_count

const typeOf = (t: string) => TYPE[t as InboxItemType] ?? OTHER;
/** Where the item is handled. Only a path of this app is followed; anything else falls back to the task. */
const hrefOf = (it: InboxItem) => (typeof it.link === 'string' && it.link.startsWith('/') && !it.link.startsWith('//') ? it.link
  : it.task_id ? `/tasks/${it.task_id}` : '/inbox');

/** A question is answered in the question area of the task page: when that page draws it - however long its data takes -
 *  bring it into view, once. Given up when the user leaves the page or starts to move around it themselves. */
function revealQuestion() {
  const path = window.location.pathname;
  const TOOK_OVER = ['wheel', 'touchmove', 'keydown', 'pointerdown'] as const;
  const watch = new MutationObserver(() => look());
  const stop = () => {
    watch.disconnect();
    window.removeEventListener('popstate', left);
    window.removeEventListener(NAV_EVENT, left);
    TOOK_OVER.forEach((t) => window.removeEventListener(t, stop, true));
  };
  const left = () => { if (window.location.pathname !== path) stop(); };
  const look = () => {
    if (window.location.pathname !== path) { stop(); return; }
    const panel = document.querySelector<HTMLElement>('[data-testid="question-panel"]');
    if (!panel) return;
    stop();
    panel.scrollIntoView({ block: 'center' });
  };
  watch.observe(document.body, { childList: true, subtree: true });
  window.addEventListener('popstate', left);
  window.addEventListener(NAV_EVENT, left);
  TOOK_OVER.forEach((t) => window.addEventListener(t, stop, { capture: true, passive: true }));
  look();
}

type Loaded = Inbox & { fetchedFor: Filter };
type LoadError = ApiError & { fetchedFor?: Filter };
/** One answer of GET /me/inbox, or its failure, labelled with the filter it was asked for: an answer (or an error) of
 *  another filter says nothing about this one - the list is cut at 200, so even the whole inbox cannot stand in for a type. */
const load = (filter: Filter): Promise<Loaded> => api<Inbox>(`/me/inbox${filter ? `?type=${filter}` : ''}`).then(
  (r) => ({ ...r, fetchedFor: filter }),
  (e: LoadError) => { e.fetchedFor = filter; throw e; });

type Sent = 'ok' | 'gone' | 'failed';
/** What I just marked: shown at once. `since` ties it to this occurrence (a reopened item is unread again); `seq` to the
 *  request that set it, so a failed request takes back only its own mark. */
type Mark = { unread: boolean; since: string | null; seq: number };
type Notice = { retry: () => void; href?: string };

export function InboxPage({ go }: { go: (p: string) => void }) {
  const [search, setSearch] = useSearch();
  const raw = search.get('type') ?? '';
  const filter: Filter = FILTERS.some((f) => f.key === raw) ? (raw as Filter) : '';
  const { data, error, reload } = usePoll(() => load(filter), POLL_MS, [filter]);
  // The unread number of the whole inbox. With a type chosen the list's own number counts that type only, so ask again.
  const whole = usePoll<Inbox | null>(() => (filter ? api<Inbox>('/me/inbox') : Promise.resolve(null)), POLL_MS, [filter]);
  const reloadWhole = whole.reload;

  const [marked, setMarked] = useState<Record<string, Mark>>({});
  const [sending, setSending] = useState(0);            // POST /me/inbox/read not answered yet
  const [allRead, setAllRead] = useState(false);        // 全部標為已讀 was sent: nothing is unread until the server says otherwise
  const [notice, setNotice] = useState<Notice | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const seq = useRef(0);
  const pageRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  // only an answer for this filter is shown; until it comes: loading, or - when the request failed - the error with 重試
  const usable = data && data.fetchedFor === filter ? data : undefined;
  const failed = !usable && error && (error as LoadError).fetchedFor === filter ? error : undefined;
  const items = (usable?.items ?? []).filter((it) => !filter || typeOf(it.type).filter === filter)
    .map((it) => (marked[it.key] && marked[it.key].since === it.since ? { ...it, unread: marked[it.key].unread } : it));
  const anyUnread = items.some((it) => it.unread);
  const pending = Object.keys(marked).length > 0;
  const counted = filter ? whole.data ?? undefined : usable;   // the answer that carries the number of the whole inbox
  const total = allRead ? 0 : counted?.unread_count;

  // A mark is kept until the server says the same. While a request is on its way an answer may be older than it, so
  // nothing is dropped then; every request ends with a reload, and that answer decides.
  useEffect(() => {
    if (!data || sending > 0) return;
    setMarked((m) => {
      const keep = Object.entries(m).filter(([k, v]) => {
        const it = data.items.find((x) => x.key === k);
        return it !== undefined && it.since === v.since && it.unread !== v.unread;
      });
      return keep.length === Object.keys(m).length ? m : Object.fromEntries(keep);
    });
  }, [data, sending]);
  // a new number for the whole inbox arrived (requests in flight were dropped by the reload): it replaces the assumption
  useEffect(() => { if (sending === 0) setAllRead(false); }, [counted]);  // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (counted && !pending && !allRead && sending === 0) window.dispatchEvent(new CustomEvent(COUNTED, { detail: counted.unread_count }));
  }, [counted, pending, allRead, sending]);

  /** Tell the server. Requests go out one after the other, in the order I asked: two quick toggles of one row can then
   *  not be committed in the wrong order, and the last thing I asked for is what the server ends with. */
  const mark = useCallback((targets: InboxItem[], read: boolean, all = false): Promise<Sent> => {
    if (targets.length === 0 && !all) return Promise.resolve('ok');
    const mine = ++seq.current;
    setNotice(null);
    setSending((n) => n + 1);
    if (all) setAllRead(true);
    setMarked((m) => ({ ...m, ...Object.fromEntries(targets.map((it) => [it.key, { unread: !read, since: it.since, seq: mine }])) }));
    const send = async (): Promise<Sent> => {
      let sent: Sent = 'ok';
      try {
        await post('/me/inbox/read', all ? { all: true, read: true } : { keys: targets.map((it) => it.key), read });
      } catch (e) {
        // 404: the item was handled meanwhile and is gone; the reload shows that
        sent = (e as ApiError).status === 404 ? 'gone' : 'failed';
        setMarked((m) => Object.fromEntries(Object.entries(m).filter(([k, v]) => !(v.seq === mine && targets.some((it) => it.key === k)))));
        if (all) setAllRead(false);
        if (sent === 'failed') setNotice({ retry: () => void mark(targets, read, all) });
      }
      setSending((n) => n - 1);
      reload();
      reloadWhole();
      window.dispatchEvent(new Event(CHANGED));
      return sent;
    };
    const result = queue.current.then(send);
    queue.current = result;
    return result;
  }, [reload, reloadWhole]);

  const follow = (it: InboxItem) => {
    go(hrefOf(it));
    if (it.type === 'question') revealQuestion();
  };
  /** Mark it read, then go where it is handled. If the mark cannot be saved I stay here - the message would be gone with
   *  the page - and offer to try again or to go without marking. */
  const openItem = async (it: InboxItem) => {
    if (it.unread && (await mark([it], true)) === 'failed') {
      setNotice({ retry: () => void openItem(it), href: hrefOf(it) });
      return;
    }
    follow(it);
  };
  const open = (e: MouseEvent, it: InboxItem) => {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) {  // new tab or window: the browser follows the href
      if (it.unread) void mark([it], true);
      return;
    }
    e.preventDefault();
    void openItem(it);
  };
  // 全部標為已讀 is always the whole inbox (PM5-R11, contract §3.2), whatever type is shown and beyond the 200 listed
  const markAll = () => void mark(items.filter((it) => it.unread), true, true);
  const canMarkAll = !!usable && !allRead && (anyUnread || (total ?? 0) > 0);

  // When a refresh takes away the row that has the focus (someone handled the item), the focus would fall to the page and
  // the keys would start from the top again. Remember where the focus is before the rows change and move it to the row
  // that took the place - the one before it if it was the last; with no row left, to the chosen type.
  const focused = useRef<{ key: string; index: number } | null>(null);
  const active = listRef.current ? document.activeElement?.closest('[data-testid="inbox-row"]') ?? null : null;
  focused.current = active && listRef.current?.contains(active)
    ? { key: active.getAttribute('data-key') ?? '', index: Array.from(listRef.current.children).indexOf(active) } : null;
  const keyList = items.map((it) => it.key).join('\n');
  useLayoutEffect(() => {
    const was = focused.current;
    if (!was || keyList.split('\n').includes(was.key)) return;
    const links = Array.from(listRef.current?.querySelectorAll<HTMLElement>('[data-testid="inbox-open"]') ?? []);
    const next = links[Math.min(was.index, links.length - 1)]
      ?? pageRef.current?.querySelector<HTMLElement>('.inbox-chip[aria-pressed="true"]');
    next?.focus();
  }, [keyList]);

  // J/K and ↑/↓ move, U toggles read; Enter is the link's own. The handler reads the newest rows through a ref.
  const keys = useRef({ items, mark });
  keys.current = { items, mark };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName))) return;
      if (document.querySelector('dialog[open]')) return;
      const links = Array.from(listRef.current?.querySelectorAll<HTMLAnchorElement>('[data-testid="inbox-open"]') ?? []);
      if (links.length === 0) return;
      const row = document.activeElement?.closest('[data-testid="inbox-row"]') ?? null;
      const at = row ? links.findIndex((l) => l.closest('[data-testid="inbox-row"]') === row) : -1;
      const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      const down = k === 'j' || k === 'ArrowDown';
      if (down || k === 'k' || k === 'ArrowUp') {
        if (at < 0 && k.startsWith('Arrow')) return;  // the arrows scroll the page until a row has the focus
        e.preventDefault();
        links[at < 0 ? 0 : Math.max(0, Math.min(links.length - 1, at + (down ? 1 : -1)))].focus();
      } else if (k === 'u' && row) {
        const it = keys.current.items.find((x) => x.key === row.getAttribute('data-key'));
        if (!it) return;
        e.preventDefault();
        void keys.current.mark([it], it.unread);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <section data-testid="inbox-page" className="inbox" ref={pageRef}>
      <h2>收件匣</h2>
      <p className="muted small">等你處理的事：提問、核准、放行，以及需要處理的狀況。處理完的項目會自己消失。</p>
      <div className="inbox-bar">
        <div className="inbox-chips" role="group" aria-label="類型">
          {FILTERS.map((f) => (
            <button key={f.id} type="button" className={f.key === filter ? 'inbox-chip on' : 'inbox-chip'} aria-pressed={f.key === filter}
              data-testid={`inbox-filter-${f.id}`} onClick={() => setSearch({ type: f.key || null })}>{f.label}</button>
          ))}
        </div>
        <button type="button" className="secondary" data-testid="inbox-mark-all" onClick={markAll} disabled={!canMarkAll}
          title={filter ? '整個收件匣，不只這個類型' : undefined}>全部標為已讀</button>
      </div>
      {notice && (
        <div className="banner error inbox-notice" role="alert" data-testid="inbox-mark-error">
          <span>無法更新已讀狀態。</span>
          <button type="button" className="secondary" data-testid="inbox-mark-retry" onClick={notice.retry}>再試一次</button>
          {notice.href !== undefined && (
            <a href={notice.href} data-testid="inbox-open-anyway"
              onClick={(e) => { e.preventDefault(); go(notice.href as string); }}>不標記，直接前往</a>
          )}
        </div>
      )}
      {!usable ? (
        failed ? (
          <div className="card pad inbox-state" role="alert" data-testid="inbox-error">
            <p>{failed.status === 0 ? 'Engine 目前無法連線，收件匣載入不了。' : `收件匣載入失敗（${failed.code}）。`}</p>
            <button type="button" data-testid="inbox-retry" onClick={reload}>重試</button>
          </div>
        ) : <p className="muted inbox-state" data-testid="inbox-loading" aria-busy="true">載入中…</p>
      ) : items.length === 0 ? (
        <div className="card pad inbox-state" data-testid="inbox-empty">
          {filter ? <><p className="muted">這個類型沒有等你處理的事。</p>
            <button type="button" className="secondary" data-testid="inbox-show-all" onClick={() => setSearch({ type: null })}>顯示全部</button></>
            : <p className="muted">沒有等你處理的事。</p>}
        </div>
      ) : (
        <ul className="card inbox-list" data-testid="inbox-list" ref={listRef}>
          {items.map((it) => {
            const t = typeOf(it.type);
            return (
              <li key={it.key} className={it.unread ? 'inbox-row unread' : 'inbox-row'} data-testid="inbox-row" data-key={it.key}
                data-type={it.type} data-unread={it.unread ? 'true' : 'false'}>
                <a className="inbox-open" href={hrefOf(it)} data-testid="inbox-open" onClick={(e) => open(e, it)}>
                  {it.unread ? <span className="inbox-dot" data-testid="inbox-dot" role="img" aria-label="未讀" /> : <span className="inbox-dot-space" />}
                  <span className={`inbox-type tone-${t.tone}`}><span className="inbox-icon" aria-hidden="true">{t.icon}</span>{t.label}</span>
                  <span className="inbox-title">{it.title}</span>
                  <time className="inbox-time muted small" dateTime={it.since ?? undefined} title={fmt(it.since)}>{fmt(it.since)}</time>
                </a>
                <button type="button" className="link small inbox-toggle" data-testid="inbox-toggle-read" onClick={() => void mark([it], it.unread)}>
                  {it.unread ? '標為已讀' : '標為未讀'}</button>
              </li>
            );
          })}
        </ul>
      )}
      {usable && usable.items.length >= 200 && <p className="muted small inbox-hint">只列出最新的 200 筆。</p>}
      <p className="muted small inbox-hint" data-testid="inbox-hint">
        鍵盤：<kbd>J</kbd>／<kbd>K</kbd> 或 <kbd>↑</kbd>／<kbd>↓</kbd> 移動・<kbd>Enter</kbd> 打開・<kbd>U</kbd> 切換已讀
      </p>
    </section>
  );
}

/** The unread number next to the nav link; renders nothing when it is 0. */
export function InboxBadge() {
  const { data, reload } = usePoll(() => api<Inbox>('/me/inbox'), BADGE_MS, []);
  const [told, setTold] = useState<number | null>(null);  // from the inbox page, newer than my own last answer
  useEffect(() => setTold(null), [data]);
  useEffect(() => {
    const counted = (e: Event) => { const n = (e as CustomEvent<number>).detail; if (typeof n === 'number') setTold(n); };
    window.addEventListener(CHANGED, reload);
    window.addEventListener(COUNTED, counted);
    return () => { window.removeEventListener(CHANGED, reload); window.removeEventListener(COUNTED, counted); };
  }, [reload]);
  const n = told ?? data?.unread_count ?? 0;
  if (!(n > 0)) return null;
  return <span className="inbox-badge" data-testid="inbox-unread" title={`${n} 個未讀`} aria-label={`${n} 個未讀`}>{n}</span>;
}
