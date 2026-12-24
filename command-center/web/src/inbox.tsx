// PM-5: 收件匣 (ADR-0028 §6). "What is waiting for me?" - one list computed by the Engine (GET /me/inbox); nothing is stored
// here but which items I have read. The type filter lives in the URL (?type=), so reload, back and a pasted link agree.
import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { api, post, type ApiError } from './api';
import { fmt, usePoll } from './common';
import { useSearch } from './route';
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

/** A question is answered in the question area of the task page: once that page has drawn it, bring it into view. */
function revealQuestion() {
  const path = window.location.pathname;
  let tries = 0;
  const look = () => {
    if (window.location.pathname !== path) return;
    const panel = document.querySelector<HTMLElement>('[data-testid="question-panel"]');
    if (panel) { panel.scrollIntoView({ block: 'center' }); return; }
    if (++tries < 50) window.setTimeout(look, 100);
  };
  window.setTimeout(look, 0);
}

export function InboxPage({ go }: { go: (p: string) => void }) {
  const [search, setSearch] = useSearch();
  const raw = search.get('type') ?? '';
  const filter: Filter = FILTERS.some((f) => f.key === raw) ? (raw as Filter) : '';
  const { data, error, reload } = usePoll(
    () => api<Inbox>(`/me/inbox${filter ? `?type=${filter}` : ''}`).then((r) => ({ ...r, fetchedFor: filter })), POLL_MS, [filter]);
  // What I just marked, shown at once and kept until the server says the same (a poll that was already on its way would
  // otherwise flip the row back for a moment). `since` ties it to this occurrence: a reopened item is unread again.
  const [marked, setMarked] = useState<Record<string, { unread: boolean; since: string | null }>>({});
  const [failed, setFailed] = useState(false);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    if (!data) return;
    setMarked((m) => {
      const keep = Object.entries(m).filter(([k, v]) => {
        const it = data.items.find((x) => x.key === k);
        return it !== undefined && it.since === v.since && it.unread !== v.unread;
      });
      return keep.length === Object.keys(m).length ? m : Object.fromEntries(keep);
    });
  }, [data]);

  // data of another filter can answer only if it is the whole inbox; otherwise wait for the right answer instead of
  // flashing "nothing here"
  const usable = data && (data.fetchedFor === filter || data.fetchedFor === '') ? data : undefined;
  const items = (usable?.items ?? []).filter((it) => !filter || typeOf(it.type).filter === filter)
    .map((it) => (marked[it.key] && marked[it.key].since === it.since ? { ...it, unread: marked[it.key].unread } : it));
  const anyUnread = items.some((it) => it.unread);
  const pending = Object.keys(marked).length > 0;

  useEffect(() => {
    if (data && data.fetchedFor === '' && !pending) window.dispatchEvent(new CustomEvent(COUNTED, { detail: data.unread_count }));
  }, [data, pending]);

  const mark = useCallback(async (targets: InboxItem[], read: boolean, all = false) => {
    if (targets.length === 0 && !all) return;
    setFailed(false);
    setMarked((m) => ({ ...m, ...Object.fromEntries(targets.map((it) => [it.key, { unread: !read, since: it.since }])) }));
    try {
      await post('/me/inbox/read', all ? { all: true, read: true } : { keys: targets.map((it) => it.key), read });
    } catch (e) {
      setMarked((m) => Object.fromEntries(Object.entries(m).filter(([k]) => !targets.some((it) => it.key === k))));
      if ((e as ApiError).status !== 404) setFailed(true);  // 404: the item was handled meanwhile and is gone; the reload shows that
    }
    reload();
    window.dispatchEvent(new Event(CHANGED));
  }, [reload]);

  const open = (e: MouseEvent, it: InboxItem) => {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) {  // new tab or window: the browser follows the href
      if (it.unread) void mark([it], true);
      return;
    }
    e.preventDefault();
    void (async () => {
      if (it.unread) await mark([it], true);
      go(hrefOf(it));
      if (it.type === 'question') revealQuestion();
    })();
  };
  // 全部標為已讀: with a type chosen it means the rows on screen; without, everything (also beyond the 200 listed)
  const markAll = () => void mark(items.filter((it) => it.unread), true, !filter);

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
    <section data-testid="inbox-page" className="inbox">
      <h2>收件匣</h2>
      <p className="muted small">等你處理的事：提問、核准、放行，以及需要處理的狀況。處理完的項目會自己消失。</p>
      <div className="inbox-bar">
        <div className="inbox-chips" role="group" aria-label="類型">
          {FILTERS.map((f) => (
            <button key={f.id} type="button" className={f.key === filter ? 'inbox-chip on' : 'inbox-chip'} aria-pressed={f.key === filter}
              data-testid={`inbox-filter-${f.id}`} onClick={() => setSearch({ type: f.key || null })}>{f.label}</button>
          ))}
        </div>
        <button type="button" className="secondary" data-testid="inbox-mark-all" onClick={markAll}
          disabled={!usable || (!anyUnread && (!!filter || usable.unread_count === 0 || pending))}>全部標為已讀</button>
      </div>
      {failed && <div className="banner error" role="alert" data-testid="inbox-mark-error">無法更新已讀狀態，請再試一次。</div>}
      {!usable ? (
        error && !data ? (
          <div className="card pad inbox-state" role="alert" data-testid="inbox-error">
            <p>{error.status === 0 ? 'Engine 目前無法連線，收件匣載入不了。' : `收件匣載入失敗（${error.code}）。`}</p>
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
