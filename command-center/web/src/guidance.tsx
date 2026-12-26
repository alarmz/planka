// PM-9: 專案的 Agent 指引 (ADR-0028 §10). The owner writes extra guidance for every AI agent of the project; everyone with a
// grant can read it and its history. The server decides who may edit (`can_edit`) and rejects a stale `base_revision` (409).
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, put } from './api';
import { Banner, Crumb, Denied, fmt, usePoll } from './common';
import { NAV_EVENT } from './route';
import './pm-project.css';

export type GuidanceRevision = { revision: number; updated_by: string | null; updated_at: string | null };
export type Guidance = { content: string; revision: number | null; updated_by: string | null; updated_at: string | null;
  history: GuidanceRevision[]; can_edit?: boolean };
type GuidanceAt = { content: string; revision: number; updated_by?: string | null; updated_at?: string | null };

export const GUIDANCE_MAX = 4000;
const LEAVE_TEXT = '指引有尚未儲存的修改，離開後會遺失。確定要離開嗎？';
const CONFLICT_TEXT = '別人剛剛改過，請重新載入後再修改';
const num = (n: number) => n.toLocaleString('en-US');

/** Characters as the Engine counts them (code points, like Python's len()), not UTF-16 units. */
export const charCount = (text: string): number => [...text].length;

export function draftStatus(draft: string, saved: string): { count: number; counter: string; over: boolean; dirty: boolean; canSave: boolean } {
  const count = charCount(draft);
  const over = count > GUIDANCE_MAX;
  const dirty = draft !== saved;
  return { count, counter: `${num(count)} / ${num(GUIDANCE_MAX)}`, over, dirty, canSave: dirty && !over };
}

export function saveErrorText(e: unknown): string {
  const x = e as ApiError;
  if (x.status === 409) return CONFLICT_TEXT;
  if (x.status === 403 || x.status === 404) return '只有專案 owner 可以修改指引。';
  if (x.status === 400) return `內容不符合規定（上限 ${num(GUIDANCE_MAX)} 字）。`;
  if (x.status === 0) return 'Engine 目前無法連線，尚未儲存。';
  return `儲存失敗（${x.code ?? x.status}）`;
}

/** Text being typed and the revision it is an edit of. A save always names that revision as `base_revision`, so a newer one
 *  loaded under the text (a reload, or the refresh after a save) is never overwritten unseen: the Engine answers 409. */
export type Draft = { text: string; base: number };

export const editDraft = (prev: Draft | null, text: string, baseRevision: number): Draft => ({ text, base: prev ? prev.base : baseRevision });

/** After a save was answered: what was typed after the request left stays, as an edit of the revision just saved. */
export function draftAfterSave(draft: Draft | null, submitted: string, revision: number): Draft | null {
  return !draft || draft.text === submitted ? null : { text: draft.text, base: revision };
}

/** The part of `window` the leave guard uses (a test passes a small stand-in). */
export type GuardWindow = {
  addEventListener(type: string, listener: (e: Event) => void, capture?: boolean): void;
  confirm(text: string): boolean;
  location: { pathname: string; search: string };
  history: { pushState(data: unknown, unused: string, url: string): void; back(): void; go(delta: number): void };
  navigation?: { currentEntry?: { index: number } | null };
};

/** Ask before an in-app navigation (links, the back and forward buttons) while armed, and undo the navigation when refused.
 *  It has to hear the event before the router does: a router that is told about the other address first replaces this page, and
 *  the typed text is gone before anyone was asked. Listeners on `window` run in the order they were added, so this one is added
 *  once, when this module is loaded, which is before any component's effect (the router's listener in App.tsx).
 *  A refused back/forward returns by moving in the history (the Navigation API tells the position): adding an entry instead
 *  would delete the pages the user could still go forward to. Browsers without that API fall back to adding the entry. */
export function createLeaveGuard(win: GuardWindow): { arm: () => void; disarm: () => void } {
  let page: { path: string; url: string; index: number | null } | null = null;
  const index = (): number | null => win.navigation?.currentEntry?.index ?? null;
  const on = (e: Event) => {
    if (!page) return;
    if (win.location.pathname === page.path) { page.index = index(); return; } // still here, or back here after a refused leave
    if (win.confirm(LEAVE_TEXT)) { page = null; return; }
    e.stopImmediatePropagation(); // the router never hears about the other address
    const now = index();
    if (e.type !== 'popstate') win.history.back(); // a link: the router's pushState already happened, take it back
    else if (page.index !== null && now !== null && now !== page.index) win.history.go(page.index - now);
    else win.history.pushState(null, '', page.url);
  };
  win.addEventListener(NAV_EVENT, on, true);
  win.addEventListener('popstate', on, true);
  return {
    arm: () => { page = { path: win.location.pathname, url: win.location.pathname + win.location.search, index: index() }; },
    disarm: () => { page = null; },
  };
}

const leaveGuard = typeof window === 'undefined' ? null : createLeaveGuard(window);

/** While there are unsaved changes: closing or reloading the tab asks (browser prompt), and so does in-app navigation. */
function useLeaveGuard(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return undefined;
    const unload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    leaveGuard?.arm();
    window.addEventListener('beforeunload', unload);
    return () => {
      leaveGuard?.disarm();
      window.removeEventListener('beforeunload', unload);
    };
  }, [dirty]);
}

/** The text itself: an auto-growing monospace textarea with a counter and 儲存 for the owner, read-only text for everyone else.
 *  `locked`: the latest revision is being loaded, so the text cannot be changed or saved until it is on screen. */
export function GuidanceEditor({ canEdit, saved, draft, busy, locked = false, onDraft, onSave }: { canEdit: boolean; saved: string;
  draft: string; busy: boolean; locked?: boolean; onDraft: (text: string) => void; onSave: () => void }) {
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [draft, canEdit]);
  if (!canEdit) {
    return saved
      ? <pre className="guidance-text" data-testid="guidance-readonly">{saved}</pre>
      : <p className="muted" data-testid="guidance-readonly" data-empty="true">還沒有指引。專案 owner 可以在這一頁填寫。</p>;
  }
  const s = draftStatus(draft, saved);
  return (
    <form className="guidance-editor" onSubmit={(e) => { e.preventDefault(); if (s.canSave && !busy && !locked) onSave(); }}>
      <label>指引內容
        <textarea ref={box} data-testid="guidance-input" readOnly={locked} aria-busy={locked || undefined} value={draft} rows={8}
          spellCheck={false} aria-describedby="guidance-count" aria-invalid={s.over || undefined}
          placeholder={'例如：\n- 測試要能在 BusyBox 上跑\n- commit 訊息用英文\n- 不要動 vendor/ 目錄'}
          onChange={(e) => onDraft(e.target.value)} />
      </label>
      <div className="guidance-bar">
        <span>
          <span id="guidance-count" className="guidance-count" data-testid="guidance-count" data-over={s.over ? 'true' : 'false'}>{s.counter}</span>
          {s.dirty && !s.over && <span className="muted small" data-testid="guidance-dirty">　尚未儲存</span>}
        </span>
        <button type="submit" data-testid="guidance-save" disabled={!s.canSave || busy || locked}>{busy ? '儲存中…' : '儲存'}</button>
      </div>
      {s.over && <p className="guidance-over" role="alert" data-testid="guidance-over">超過 {num(GUIDANCE_MAX)} 字的上限（多了 {num(s.count - GUIDANCE_MAX)} 字），請刪減後再儲存。</p>}
    </form>
  );
}

function History({ projectId, items, current }: { projectId: string; items: GuidanceRevision[]; current: number }) {
  const [old, setOld] = useState<{ revision: number; content?: string; error?: string } | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const panel = useRef<HTMLElement>(null);
  const open = old?.revision ?? null;
  // The panel takes the focus when it opens: Esc works at once and a long history does not have to be tabbed through.
  useEffect(() => { if (open !== null) panel.current?.focus(); }, [open]);
  const load = async (revision: number) => {
    setOld({ revision });
    try {
      const r = await api<GuidanceAt>(`/projects/${projectId}/guidance/${revision}`);
      setOld((o) => (o?.revision === revision ? { revision, content: r.content } : o));
    } catch (e) {
      const x = e as ApiError;
      setOld((o) => (o?.revision === revision ? { revision, error: x.status === 0 ? 'Engine 目前無法連線。' : `載入失敗（${x.code}）` } : o));
    }
  };
  const close = () => { setOld(null); opener.current?.focus(); };
  const onEsc = (e: { key: string }) => { if (e.key === 'Escape' && open !== null) close(); };
  const rows = [...items].sort((a, b) => b.revision - a.revision);
  return (
    <>
      <h3>修改紀錄</h3>
      {rows.length === 0 ? <p className="muted" data-testid="guidance-history-empty">還沒有修改紀錄。</p> : (
        <div className="card">
          <table className="table guidance-history" data-testid="guidance-history" onKeyDown={onEsc}>
            <thead><tr><th>版本</th><th>修改者</th><th>時間</th><th><span className="muted">內容</span></th></tr></thead>
            <tbody>
              {rows.map((h) => (
                <tr key={h.revision} data-testid="guidance-history-row" data-revision={h.revision} data-open={open === h.revision ? 'true' : 'false'}>
                  <td>第 {h.revision} 版{h.revision === current && <span className="pill">目前</span>}</td>
                  <td>{h.updated_by ?? '—'}</td>
                  <td>{fmt(h.updated_at)}</td>
                  <td className="gh-actions"><button type="button" className="secondary" data-testid="guidance-history-open" aria-expanded={open === h.revision}
                    onClick={(e) => { if (open === h.revision) close(); else { opener.current = e.currentTarget; void load(h.revision); } }}>
                    {open === h.revision ? '收起' : '檢視內容'}</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {old && (
        <section ref={panel} tabIndex={-1} className="card pad guidance-old" data-testid="guidance-old" data-revision={old.revision}
          aria-label={`第 ${old.revision} 版的內容`} onKeyDown={onEsc}>
          <header><h3>第 {old.revision} 版的內容（唯讀）</h3><button type="button" className="secondary" data-testid="guidance-old-close" onClick={close}>關閉</button></header>
          {old.error ? (
            <div data-testid="guidance-old-error">
              <Banner text={old.error} />
              <button type="button" className="secondary" data-testid="guidance-old-retry"
                onClick={() => { panel.current?.focus(); void load(old.revision); }}>重試</button>{/* the button goes away: keep the focus in the panel */}
            </div>
          ) : old.content === undefined ? <p className="muted" data-testid="guidance-old-loading">載入中…</p>
            : old.content === '' ? <p className="muted" data-testid="guidance-old-content" data-empty="true">這一版把指引清空了。</p>
            : <pre className="guidance-text" data-testid="guidance-old-content">{old.content}</pre>}
        </section>
      )}
    </>
  );
}

export function GuidancePage({ projectId, go }: { projectId: string; go: (p: string) => void }) {
  // Loaded once, not polled: a background refresh must never replace what the owner is typing.
  const { data, error, reload } = usePoll(() => api<Guidance>(`/projects/${projectId}/guidance`), 0, [projectId]);
  const [draft, setDraft] = useState<Draft | null>(null); // null: nothing typed yet, show the saved text
  const [mine, setMine] = useState<{ content: string; revision: number } | null>(null); // what this page saved last
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ text: string; conflict: boolean } | null>(null);
  // 「重新載入最新版本」was pressed and has not been answered: usePoll hands out a new `data` (or a new `error`) when it is.
  const [asked, setAsked] = useState<{ data?: Guidance; error?: ApiError } | null>(null);
  const loading = !!asked && asked.data === data && asked.error === error;

  const base = data && mine && mine.revision >= (data.revision ?? 0) ? mine : data ? { content: data.content, revision: data.revision ?? 0 } : null;
  const live = draft && base && draft.text !== base.content ? draft : null; // text equal to what is saved is no draft
  const shown = live?.text ?? base?.content ?? '';
  const dirty = !!live && !!data?.can_edit;
  const stale = !!live && !!base && live.base !== base.revision; // a newer revision arrived under the text being typed
  useLeaveGuard(dirty);

  const save = async () => {
    if (!live) return;
    const sent = live;
    setBusy(true); setNotice(null); setFailure(null);
    try {
      const r = await put<{ revision?: number }>(`/projects/${projectId}/guidance`, { content: sent.text, base_revision: sent.base });
      const revision = typeof r?.revision === 'number' ? r.revision : sent.base + 1;
      setMine({ content: sent.text, revision });
      setDraft((d) => draftAfterSave(d, sent.text, revision)); // typing during the request is not thrown away
      setNotice(`已儲存為第 ${revision} 版，下一次執行開始生效`);
      reload();
    } catch (e) {
      setFailure({ text: saveErrorText(e), conflict: (e as ApiError).status === 409 }); // the typed text stays in the box
    }
    setBusy(false);
  };
  const type = (text: string) => {
    if (!base || loading) return;
    setDraft((d) => editDraft(d && d.text !== base.content ? d : null, text, base.revision));
    setNotice(null);
  };
  const reloadLatest = () => {
    if (dirty && !window.confirm('重新載入會以最新版本取代你輸入的內容（可以先複製起來）。確定要重新載入嗎？')) return;
    setDraft(null); setMine(null); setFailure(null); setNotice(null); setAsked({ data, error }); reload();
  };
  const conflict = failure?.conflict || stale;

  return (
    <section data-testid="guidance-page">
      <Crumb projectId={projectId} go={go} trail={[{ label: 'Agent 指引' }]} tab="guidance" />
      <h2>Agent 指引</h2>
      <p className="guidance-intro muted" data-testid="guidance-intro">這段文字會交給這個專案的每一個 AI agent（開發、審查、驗證）。開發 agent 會把它當成要遵守的要求；審查與驗證 agent 只把它當背景資訊。它不能改變系統規則，例如審查、驗證與核准合併一定會進行。修改後從下一次執行開始生效，而且不需要第二個人核准，請小心填寫。</p>
      {error && !data && (
        <div data-testid="guidance-error">
          <Denied error={error} />
          {![403, 404].includes(error.status) && <button type="button" className="secondary" data-testid="guidance-retry" onClick={reload}>重試</button>}
        </div>
      )}
      {!error && !data && <p className="muted pm-state" data-testid="guidance-loading">載入中…</p>}
      {data && base && (
        <>
          <div className="card pad" data-testid="guidance-card" data-can-edit={data.can_edit ? 'true' : 'false'} data-revision={base.revision}>
            <GuidanceEditor canEdit={!!data.can_edit} saved={base.content} draft={shown} busy={busy} locked={loading} onDraft={type}
              onSave={() => void save()} />
            <p className="muted small guidance-meta" data-testid="guidance-meta">
              {base.revision > 0 ? `目前是第 ${base.revision} 版` : '還沒有任何版本'}
              {base.revision > 0 && base.revision === data.revision && data.updated_by ? `，${data.updated_by} 於 ${fmt(data.updated_at)} 修改` : ''}
              {!data.can_edit && '。只有專案 owner 可以修改。'}
            </p>
            {loading && <p className="muted small guidance-meta" role="status" data-testid="guidance-reloading">正在載入最新版本…</p>}
            {notice && <p className="pm-notice" role="status" data-testid="guidance-saved">{notice}</p>}
            {(failure || stale) && (
              <div data-testid="guidance-save-error" data-conflict={conflict ? 'true' : 'false'}>
                <Banner text={failure?.text ?? CONFLICT_TEXT} />
                {conflict && <button type="button" className="secondary" data-testid="guidance-reload" onClick={reloadLatest}>重新載入最新版本</button>}
              </div>
            )}
          </div>
          <History projectId={projectId} items={data.history ?? []} current={base.revision} />
        </>
      )}
    </section>
  );
}
