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
  if (x.status === 409) return '別人剛剛改過，請重新載入後再修改';
  if (x.status === 403 || x.status === 404) return '只有專案 owner 可以修改指引。';
  if (x.status === 400) return `內容不符合規定（上限 ${num(GUIDANCE_MAX)} 字）。`;
  if (x.status === 0) return 'Engine 目前無法連線，尚未儲存。';
  return `儲存失敗（${x.code ?? x.status}）`;
}

/** Ask before leaving while there are unsaved changes: closing or reloading the tab (browser prompt), and in-app navigation
 *  (links, the back button). The in-app listeners run in the capture phase on `window`, i.e. before the router's own, so a
 *  refused navigation never reaches it; the address is then put back. */
function useLeaveGuard(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return undefined;
    const here = window.location.pathname;
    const url = here + window.location.search;
    const unload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    const nav = (e: Event) => {
      if (window.location.pathname === here || window.confirm(LEAVE_TEXT)) return;
      e.stopImmediatePropagation();
      if (e.type === 'popstate') window.history.pushState(null, '', url); // back/forward already happened: return to this page
      else window.history.back(); // undo the router's pushState; the popstate it causes lands on this page and is ignored above
    };
    window.addEventListener('beforeunload', unload);
    window.addEventListener(NAV_EVENT, nav, true);
    window.addEventListener('popstate', nav, true);
    return () => {
      window.removeEventListener('beforeunload', unload);
      window.removeEventListener(NAV_EVENT, nav, true);
      window.removeEventListener('popstate', nav, true);
    };
  }, [dirty]);
}

/** The text itself: an auto-growing monospace textarea with a counter and 儲存 for the owner, read-only text for everyone else. */
export function GuidanceEditor({ canEdit, saved, draft, busy, onDraft, onSave }: { canEdit: boolean; saved: string; draft: string;
  busy: boolean; onDraft: (text: string) => void; onSave: () => void }) {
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
    <form className="guidance-editor" onSubmit={(e) => { e.preventDefault(); if (s.canSave && !busy) onSave(); }}>
      <label>指引內容
        <textarea ref={box} data-testid="guidance-input" value={draft} rows={8} spellCheck={false} aria-describedby="guidance-count"
          aria-invalid={s.over || undefined} placeholder={'例如：\n- 測試要能在 BusyBox 上跑\n- commit 訊息用英文\n- 不要動 vendor/ 目錄'}
          onChange={(e) => onDraft(e.target.value)} />
      </label>
      <div className="guidance-bar">
        <span>
          <span id="guidance-count" className="guidance-count" data-testid="guidance-count" data-over={s.over ? 'true' : 'false'}>{s.counter}</span>
          {s.dirty && !s.over && <span className="muted small" data-testid="guidance-dirty">　尚未儲存</span>}
        </span>
        <button type="submit" data-testid="guidance-save" disabled={!s.canSave || busy}>{busy ? '儲存中…' : '儲存'}</button>
      </div>
      {s.over && <p className="guidance-over" role="alert" data-testid="guidance-over">超過 {num(GUIDANCE_MAX)} 字的上限（多了 {num(s.count - GUIDANCE_MAX)} 字），請刪減後再儲存。</p>}
    </form>
  );
}

function History({ projectId, items, current }: { projectId: string; items: GuidanceRevision[]; current: number }) {
  const [open, setOpen] = useState<number | null>(null);
  const [old, setOld] = useState<{ revision: number; content?: string; error?: string } | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const show = async (revision: number, button: HTMLButtonElement) => {
    opener.current = button;
    setOpen(revision); setOld({ revision });
    try {
      const r = await api<GuidanceAt>(`/projects/${projectId}/guidance/${revision}`);
      setOld((o) => (o?.revision === revision ? { revision, content: r.content } : o));
    } catch (e) {
      const x = e as ApiError;
      setOld((o) => (o?.revision === revision ? { revision, error: x.status === 0 ? 'Engine 目前無法連線。' : `載入失敗（${x.code}）` } : o));
    }
  };
  const close = () => { setOpen(null); setOld(null); opener.current?.focus(); };
  const rows = [...items].sort((a, b) => b.revision - a.revision);
  return (
    <>
      <h3>修改紀錄</h3>
      {rows.length === 0 ? <p className="muted" data-testid="guidance-history-empty">還沒有修改紀錄。</p> : (
        <div className="card">
          <table className="table guidance-history" data-testid="guidance-history">
            <thead><tr><th>版本</th><th>修改者</th><th>時間</th><th><span className="muted">內容</span></th></tr></thead>
            <tbody>
              {rows.map((h) => (
                <tr key={h.revision} data-testid="guidance-history-row" data-revision={h.revision} data-open={open === h.revision ? 'true' : 'false'}>
                  <td>第 {h.revision} 版{h.revision === current && <span className="pill">目前</span>}</td>
                  <td>{h.updated_by ?? '—'}</td>
                  <td>{fmt(h.updated_at)}</td>
                  <td className="gh-actions"><button type="button" className="secondary" data-testid="guidance-history-open" aria-expanded={open === h.revision}
                    onClick={(e) => (open === h.revision ? close() : void show(h.revision, e.currentTarget))}>
                    {open === h.revision ? '收起' : '檢視內容'}</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {old && (
        <section className="card pad guidance-old" data-testid="guidance-old" data-revision={old.revision} aria-label={`第 ${old.revision} 版的內容`}
          onKeyDown={(e) => { if (e.key === 'Escape') close(); }}>
          <header><h3>第 {old.revision} 版的內容（唯讀）</h3><button type="button" className="secondary" data-testid="guidance-old-close" onClick={close}>關閉</button></header>
          {old.error ? <Banner text={old.error} />
            : old.content === undefined ? <p className="muted">載入中…</p>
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
  const [draft, setDraft] = useState<string | null>(null); // null: nothing typed yet, show the saved text
  const [mine, setMine] = useState<{ content: string; revision: number } | null>(null); // what this page saved last
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ text: string; conflict: boolean } | null>(null);

  const base = data && mine && mine.revision >= (data.revision ?? 0) ? mine : data ? { content: data.content, revision: data.revision ?? 0 } : null;
  const shown = draft ?? base?.content ?? '';
  const dirty = !!base && !!data?.can_edit && shown !== base.content;
  useLeaveGuard(dirty);

  const save = async () => {
    if (!base) return;
    setBusy(true); setNotice(null); setFailure(null);
    try {
      const r = await put<{ revision?: number }>(`/projects/${projectId}/guidance`, { content: shown, base_revision: base.revision });
      const revision = typeof r?.revision === 'number' ? r.revision : base.revision + 1;
      setMine({ content: shown, revision }); setDraft(null);
      setNotice(`已儲存為第 ${revision} 版，下一次執行開始生效`);
      reload();
    } catch (e) {
      setFailure({ text: saveErrorText(e), conflict: (e as ApiError).status === 409 }); // the typed text stays in the box
    }
    setBusy(false);
  };
  const reloadLatest = () => {
    if (dirty && !window.confirm('重新載入會以最新版本取代你輸入的內容（可以先複製起來）。確定要重新載入嗎？')) return;
    setDraft(null); setMine(null); setFailure(null); setNotice(null); reload();
  };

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
            <GuidanceEditor canEdit={!!data.can_edit} saved={base.content} draft={shown} busy={busy} onDraft={(t) => { setDraft(t); setNotice(null); }}
              onSave={() => void save()} />
            <p className="muted small guidance-meta" data-testid="guidance-meta">
              {base.revision > 0 ? `目前是第 ${base.revision} 版` : '還沒有任何版本'}
              {base.revision > 0 && base.revision === data.revision && data.updated_by ? `，${data.updated_by} 於 ${fmt(data.updated_at)} 修改` : ''}
              {!data.can_edit && '。只有專案 owner 可以修改。'}
            </p>
            {notice && <p className="pm-notice" role="status" data-testid="guidance-saved">{notice}</p>}
            {failure && (
              <div data-testid="guidance-save-error" data-conflict={failure.conflict ? 'true' : 'false'}>
                <Banner text={failure.text} />
                {failure.conflict && <button type="button" className="secondary" data-testid="guidance-reload" onClick={reloadLatest}>重新載入最新版本</button>}
              </div>
            )}
          </div>
          <History projectId={projectId} items={data.history ?? []} current={base.revision} />
        </>
      )}
    </section>
  );
}
