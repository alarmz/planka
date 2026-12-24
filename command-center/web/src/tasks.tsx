// PM-2 任務頁 (ADR-0028 §3): every task the user may see, across projects — grouped, filtered, sorted, searched.
// Filters, grouping, sorting, the search and the collapsed groups live in the address (viewstate.ts); the chosen columns are a
// personal preference in localStorage. The list re-reads all loaded rows in one request every 5 s (`limit` = rows shown).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { api, type Agent, type ApiError, type Project } from './api';
import { fmt, Link, STATE_LABEL, usePoll } from './common';
import { ago, CheckList, Chip, ErrorRetry, FilterMenu, Menu, Segmented, SelectField, type FilterFieldDef, type Option } from './controls';
import { useSearch } from './route';
import { FLOW_ORDER } from './stages';
import { CLEAR_FILTERS, COLUMNS, columnsKey, FILTER_FIELDS, footMode, hasFilters, listPhase, MAX_ROWS, NONE, NONE_LABEL, PAGE_SIZE, parseColumns,
  parseView, projectOptions, sectionsOf, serializeColumns, SORT_KEYS, tasksQuery, toggleValue, viewParams, type Column, type FilterField,
  type Group, type Layout, type Sort, type SortKey, type TaskItem, type TaskPage, type ViewState } from './viewstate';
import './pm-tasks.css';

const SORT_LABEL: Record<SortKey, string> = { updated_at: '最近更新', created_at: '建立時間', priority: '優先度', state: '狀態' };
const GROUP_LABEL: Record<Group, string> = { none: '不分組', state: '狀態', project: '專案', agent: 'Agent', priority: '優先度', milestone: '里程碑' };
const GROUP_CHOICES: Group[] = ['none', 'state', 'project', 'agent', 'priority']; // 里程碑 joins with PM-7; a link that has it still works
export const COLUMN_LABEL: Record<Column, string> = { project: '專案', agent: 'Agent', priority: '優先度', updated_at: '更新時間',
  created_at: '建立時間', capability: '能力', wait_reason: '等待原因' };
const FIXED_COLUMNS: Option[] = [{ value: 'state', label: '狀態', disabled: true, hint: '一律顯示' }, { value: 'title', label: '標題', disabled: true, hint: '一律顯示' }];
// same wording as the task page (App.tsx WAIT_LABEL)
const WAIT_LABEL: Record<string, string> = {
  capability_unavailable: '沒有具備所需能力且有權限的 agent', pinned_agent_unavailable: '指定的 agent 無法接手',
  project_concurrency_limit: '已達專案同時執行上限', retry_backoff: '重試退避中', no_idle_agent: '沒有閒置的 agent',
};
const SEARCH_DELAY_MS = 300;
const CHOICES_MS = 60_000;

/** One user's column choice; the default columns while the signed-in user is not known. */
function readColumns(username: string | null): Column[] {
  const key = columnsKey(username);
  try { return parseColumns(key ? window.localStorage.getItem(key) : null); } catch { return parseColumns(null); }
}

/** The choices of a filter that come from the server. Read on entry, every time the filter menu opens (`reload`) and once a
 *  minute, so a project the user lost (or gained) is not offered (or missing) for the rest of the visit. This is not
 *  `usePoll`: a failed read keeps what was read before and is reported in the menu itself (`failed`, with 重試), not by the
 *  page's shared warning; a refusal (401/403/404) drops what was read. */
function useChoices<T>(fn: () => Promise<T>): { data?: T; failed: boolean; reload: () => void } {
  const [state, setState] = useState<{ data?: T; failed: boolean }>({ failed: false });
  const read = useRef(fn);
  read.current = fn;
  const seq = useRef(0); // only the newest read may answer
  const reload = useCallback(() => {
    const mine = ++seq.current;
    read.current().then(
      (data) => { if (seq.current === mine) setState({ data, failed: false }); },
      (e: ApiError) => { if (seq.current === mine) setState((s) => ({ data: [401, 403, 404].includes(e.status) ? undefined : s.data, failed: true })); },
    );
  }, []);
  useEffect(() => {
    reload();
    const timer = window.setInterval(reload, CHOICES_MS);
    return () => { seq.current += 1; window.clearInterval(timer); };
  }, [reload]);
  return { ...state, reload };
}
const choiceStatus = (c: { data?: unknown; failed: boolean }): FilterFieldDef['status'] => (c.failed ? 'error' : c.data === undefined ? 'loading' : undefined);

function cell(c: Column, t: TaskItem) {
  if (c === 'project') return <span className="pm-clip" title={t.project_name}>{t.project_name}</span>;
  if (c === 'agent') return t.agent_unix_user ? <span className="pm-clip" title={t.agent_unix_user}>{t.agent_unix_user}</span> : <span className="muted">未指定</span>;
  if (c === 'priority') return `P${t.priority}`;
  if (c === 'updated_at') return <span title={fmt(t.updated_at)}>{ago(t.updated_at)}</span>;
  if (c === 'created_at') return <span title={fmt(t.created_at)}>{ago(t.created_at)}</span>;
  if (c === 'capability') return t.capability;
  return t.wait_reason ? WAIT_LABEL[t.wait_reason] ?? t.wait_reason : <span className="muted">—</span>;
}

/** One task as a table row: state, title (the link into the task), then the chosen columns. The row itself is the keyboard
 *  target (Enter opens it); the link inside is for the mouse and is skipped by Tab so a long list is one Tab stop. */
export function TaskRow({ task: t, columns, go, tabIndex = -1, onFocus }: { task: TaskItem; columns: Column[]; go: (p: string) => void;
  tabIndex?: number; onFocus?: () => void }) {
  const to = `/tasks/${t.id}`;
  const open = (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; // new tab / new window stay the browser's
    e.preventDefault();
    go(to);
  };
  return (
    <tr className="pm-row" data-testid="task-row" data-task-id={t.id} data-state={t.state} tabIndex={tabIndex} onFocus={onFocus}>
      <td><span className={`pill st-${t.state}`}>{STATE_LABEL[t.state] ?? t.state}</span></td>
      <td className="pm-title-cell">
        <div className="pm-title">
          <a href={to} title={t.title} tabIndex={-1} data-testid="task-link" onClick={open}>{t.title}</a>
          {t.open_question_id && <span className="pill at-needs_input" data-testid="task-question-mark">等待回答</span>}
        </div>
      </td>
      {columns.map((c) => <td key={c} data-col={c} className={c === 'wait_reason' ? 'pm-wrap' : undefined}>{cell(c, t)}</td>)}
    </tr>
  );
}

/** The title search: typing waits 300 ms, then replaces the address (one history entry per search, not per keystroke).
 *  Text that is still waiting is dropped — never written later — when the address changes under it: browser back/forward
 *  (the box then shows what that address says) and 「清除全部」 (`clearSignal` changes; the box empties). */
function SearchBox({ value, onCommit, clearSignal }: { value: string; onCommit: (q: string) => void; clearSignal: number }) {
  const [text, setText] = useState(value);
  const written = useRef(value); // what this box last put in (or took from) the address
  const composing = useRef(false); // an input method is still building the word (注音、倉頡…): do not search half of it
  const timer = useRef<number | undefined>(undefined);
  const reset = useCallback((q: string) => {
    window.clearTimeout(timer.current);
    written.current = q;
    setText(q);
  }, []);
  useEffect(() => {
    if (value !== written.current) reset(value); // back, a pasted link or 清除全部 changed the search itself
  }, [value, reset]);
  useEffect(() => {
    // back/forward between two entries with the same `q` does not change `value`, but what was being typed belonged to the
    // entry we left: without this the timer would write it over the entry we arrived at
    const onPop = () => reset(parseView(window.location.search).q);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [reset]);
  const cleared = useRef(clearSignal);
  useEffect(() => {
    if (cleared.current === clearSignal) return;
    cleared.current = clearSignal;
    reset('');
  }, [clearSignal, reset]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const schedule = (next: string) => {
    window.clearTimeout(timer.current);
    if (composing.current) return;
    timer.current = window.setTimeout(() => {
      const q = next.trim();
      if (q === written.current) return;
      written.current = q;
      onCommit(q);
    }, SEARCH_DELAY_MS);
  };
  return (
    <input type="search" className="pm-search" data-testid="tasks-search" aria-label="搜尋任務標題" placeholder="搜尋標題…" maxLength={100}
      value={text} onChange={(e) => { setText(e.target.value); schedule(e.target.value); }}
      onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={(e) => { composing.current = false; schedule(e.currentTarget.value); }} />
  );
}

export function TasksPage({ go }: { go: (p: string) => void }) {
  const [search, setSearch] = useSearch();
  const searchKey = search.toString();
  const view = useMemo(() => parseView(searchKey), [searchKey]);
  /** Write only the keys that change (the rest is read from the address at that moment); defaults leave the address. */
  const update = (change: Partial<ViewState>, replace = false) => {
    const all = viewParams({ ...view, ...change });
    setSearch(Object.fromEntries(Object.keys(change).map((k) => [k, all[k]])), replace);
  };

  // rows shown: 50, +50 per 「載入更多」, back to 50 when the filter, search or sort changes (grouping keeps the rows)
  const rowsKey = tasksQuery({ ...view, group: 'none' }, PAGE_SIZE);
  const [more, setMore] = useState({ key: rowsKey, limit: PAGE_SIZE });
  const limit = more.key === rowsKey ? more.limit : PAGE_SIZE;
  const query = tasksQuery(view, limit);
  const group = view.group;
  // every result carries what it was read with; an error carries the request it answers (a refresh of the previous
  // conditions that failed says nothing about the new ones)
  const tasks = usePoll(() => api<TaskPage>(query).then((d) => ({ ...d, query, group, key: rowsKey, limit }),
    (e: ApiError) => { throw Object.assign(e, { query }); }), 5000, [query]);
  const failed = (tasks.error as (ApiError & { query?: string }) | undefined)?.query === query;
  // 專案: /projects is the newest 200 only, so the projects that have tasks are added from PM-1's whole-result groups
  const projects = useChoices(() => Promise.all([api<{ items: Project[] }>('/projects'), api<TaskPage>('/tasks?group_by=project&limit=1')])
    .then(([p, t]) => projectOptions(p.items, t.groups)));
  const agents = useChoices(() => api<{ items: Agent[] }>('/agents'));
  const reloadProjects = projects.reload, reloadAgents = agents.reload;
  const reloadChoices = useCallback(() => { reloadProjects(); reloadAgents(); }, [reloadProjects, reloadAgents]);

  // columns: each signed-in user's own choice (`/me` has no id; the username is the login name and does not change)
  const me = usePoll(() => api<{ username: string }>('/me'), 0, []);
  const user = me.data?.username ?? null;
  const userKnown = me.data !== undefined || me.error !== undefined; // or it is not going to be: default columns, nothing stored
  const stored = useMemo(() => readColumns(user), [user]);
  const [picked, setPicked] = useState<{ user: string | null; columns: Column[] } | null>(null);
  const columns = picked && picked.user === user ? picked.columns : stored;
  const toggleColumn = (c: string) => {
    const next = COLUMNS.filter((x) => (x === c ? !columns.includes(x) : columns.includes(x)));
    setPicked({ user, columns: next });
    const key = columnsKey(user);
    try { if (key) window.localStorage.setItem(key, serializeColumns(next)); } catch { /* private mode: the choice lasts for this visit */ }
  };

  const data = tasks.data;
  const items = data?.items ?? [];
  const fields: FilterFieldDef[] = useMemo(() => [
    { key: 'project_id', label: '專案', options: projects.data ?? [], status: choiceStatus(projects), onRetry: reloadProjects },
    { key: 'state', label: '狀態', options: FLOW_ORDER.map((s) => ({ value: s, label: STATE_LABEL[s] ?? s })) },
    { key: 'priority', label: '優先度', options: [0, 1, 2, 3, 4].map((p) => ({ value: String(p), label: `P${p}` })) },
    { key: 'agent_id', label: 'Agent', options: [...[...(agents.data?.items ?? [])].sort((a, b) => a.unix_user.localeCompare(b.unix_user))
      .map((a) => ({ value: a.id, label: `${a.unix_user}（${a.id.slice(0, 8)}）` })), { value: NONE, label: NONE_LABEL.agent! }],
      status: choiceStatus(agents), onRetry: reloadAgents },
  ], [projects.data, projects.failed, agents.data, agents.failed, reloadProjects, reloadAgents]);
  // a chip must read as text even before the choices have loaded, or for a value that is not among them
  const valueLabel = (field: FilterField, v: string): string => {
    const known = fields.find((f) => f.key === field)?.options.find((o) => o.value === v)?.label;
    if (known) return known;
    if (field === 'project_id') return items.find((t) => t.project_id === v)?.project_name ?? v.slice(0, 8);
    if (field === 'agent_id') return items.find((t) => t.agent_id === v)?.agent_unix_user ?? v.slice(0, 8);
    if (field === 'milestone_id') return v === NONE ? NONE_LABEL.milestone! : v.slice(0, 8);
    return v;
  };
  const chipFields: { key: FilterField; label: string }[] = [...fields.map((f) => ({ key: f.key as FilterField, label: f.label })),
    { key: 'milestone_id', label: '里程碑' }];
  const selected = Object.fromEntries(FILTER_FIELDS.map((f) => [f, view[f]]));
  const applied = chipFields.filter((f) => view[f.key].length > 0);
  const filtered = hasFilters(view); // a filter or a search

  const shownGroup = data?.group ?? group; // while a new grouping loads, the old rows keep their old headers
  const sections = useMemo(() => (data ? sectionsOf(data.group, data.items, data.groups, data.total, STATE_LABEL) : []), [data]);
  const collapsed = (key: string) => shownGroup !== 'none' && view.collapsed.includes(key);
  const visible = sections.flatMap((s) => (collapsed(s.key) ? [] : s.rows.map((t) => t.id)));
  const [focusId, setFocusId] = useState<string | null>(null);
  const tabStop = focusId && visible.includes(focusId) ? focusId : visible[0];
  // what the list area shows: the result only under the conditions it was read with (viewstate.listPhase)
  const phase = !userKnown ? 'loading' : listPhase({ shown: data?.key ?? null, wanted: rowsKey, failed, total: data?.total });
  const switching = phase === 'switching';
  // same conditions, other grouping or more rows on their way; a request that failed is not "on its way"
  const busy = switching || (data !== undefined && data.query !== query && !failed);
  const [clears, setClears] = useState(0);
  const clearAll = () => { setClears((n) => n + 1); setSearch(CLEAR_FILTERS); }; // also drops text still waiting in the search box
  const loadMore = () => {
    if (!data) return;
    const next = Math.min(MAX_ROWS, data.limit + PAGE_SIZE); // from what is on screen, not from what was asked for last
    if (next === limit) tasks.reload(); // that request failed: ask again now
    else setMore({ key: rowsKey, limit: next });
  };

  const listRef = useRef<HTMLDivElement>(null);
  // A refresh can move the focused task to another group (someone submitted it: 草稿 → 待核准). React then builds a new row
  // and the focus would fall to <body>, so J/K and Enter stop working. Remember the row that holds the focus and, when that
  // very element was removed while the focus was nowhere else, give the focus to the task's new row — without scrolling.
  // Moving on purpose (Tab or a click elsewhere) forgets it: the focus is never pulled back from the toolbar or a menu.
  const held = useRef<{ id: string; el: HTMLElement } | null>(null);
  const onListFocus = (e: FocusEvent<HTMLDivElement>) => {
    const el = e.target as HTMLElement;
    held.current = el.matches('tr[data-task-id]') ? { id: el.dataset.taskId!, el } : null;
  };
  const onListBlur = (e: FocusEvent<HTMLDivElement>) => { if (e.relatedTarget) held.current = null; };
  useEffect(() => {
    const away = (e: PointerEvent) => { if (held.current && !held.current.el.contains(e.target as Node)) held.current = null; };
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, []);
  useLayoutEffect(() => {
    const h = held.current;
    if (!h || h.el.isConnected) return;
    held.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    const row = [...(listRef.current?.querySelectorAll<HTMLElement>('tr[data-task-id]') ?? [])].find((r) => r.dataset.taskId === h.id);
    row?.focus({ preventScroll: true }); // gone from the result or in a collapsed group: nothing to focus
  });
  const onListKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const target = e.target as HTMLElement;
    const row = target.closest<HTMLElement>('tr[data-task-id]');
    if (e.key === 'Enter') {
      if (row && target === row) { e.preventDefault(); go(`/tasks/${row.dataset.taskId}`); }
      return;
    }
    const down = e.key === 'j' || e.key === 'J' || e.key === 'ArrowDown';
    const up = e.key === 'k' || e.key === 'K' || e.key === 'ArrowUp';
    if (!down && !up) return;
    const rows = [...(listRef.current?.querySelectorAll<HTMLElement>('tr[data-task-id]') ?? [])];
    const from = target.closest('tr'); // a task row or a group header: move to the nearest task row in that direction
    const next = !from ? (down ? rows[0] : rows[rows.length - 1]) // from the footer under the table
      : down ? rows.find((r) => from.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING)
        : rows.filter((r) => from.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_PRECEDING).pop();
    e.preventDefault();
    next?.focus();
  };

  const sortOptions: { value: Sort; label: string }[] = [...SORT_KEYS.map((k) => ({ value: k as Sort, label: SORT_LABEL[k] })),
    ...(view.sort.startsWith('-') ? [{ value: view.sort, label: `${SORT_LABEL[view.sort.slice(1) as SortKey]}（反向）` }] : [])];
  const groupOptions = [...GROUP_CHOICES, ...(GROUP_CHOICES.includes(group) ? [] : [group])].map((g) => ({ value: g, label: GROUP_LABEL[g] }));
  const total = data?.total ?? 0;
  const foot = footMode(items.length, total, data?.limit ?? PAGE_SIZE);
  const span = 2 + columns.length;

  return (
    <section className="pm-page" data-testid="tasks-page">
      <h2>任務</h2>
      <div className="pm-toolbar" data-testid="tasks-toolbar">
        <SearchBox value={view.q} clearSignal={clears} onCommit={(q) => update({ q }, true)} />
        <FilterMenu fields={fields} selected={selected} onOpen={reloadChoices}
          onToggle={(f, v) => update({ [f]: toggleValue(view[f as FilterField], v) })} />
        <span className="pm-spacer" />
        <SelectField label="分組" testid="tasks-group" value={group} options={groupOptions} onChange={(g) => update({ group: g, collapsed: [] })} />
        <SelectField label="排序" testid="tasks-sort" value={view.sort} options={sortOptions} onChange={(s) => update({ sort: s })} />
        <Menu label="欄位" title="要顯示的欄位" testid="tasks-columns" align="end">
          {() => <CheckList testid="column-option" selected={['state', 'title', ...columns]} onToggle={toggleColumn}
            options={[...FIXED_COLUMNS, ...COLUMNS.map((c) => ({ value: c, label: COLUMN_LABEL[c] }))]} />}
        </Menu>
        <Segmented<Layout> label="檢視方式" testid="tasks-layout" value="list" onChange={(l) => update({ layout: l })}
          options={[{ value: 'list', label: '清單' }, { value: 'board', label: '看板', disabled: true, title: '看板檢視尚未開放' }]} />
      </div>
      {applied.length > 0 && (
        <div className="pm-chips" data-testid="filter-chips">
          {applied.map((f) => (
            <Chip key={f.key} testid="filter-chip" field={f.key} removeLabel={`移除篩選：${f.label}`} onRemove={() => update({ [f.key]: [] })}>
              {f.label}：{view[f.key].map((v) => valueLabel(f.key, v)).join('、')}
            </Chip>
          ))}
          <button type="button" className="link" data-testid="filter-clear" onClick={clearAll}>清除全部</button>
        </div>
      )}

      {phase === 'error' ? (
        <ErrorRetry testid="tasks-error" onRetry={tasks.reload}
          text={tasks.error?.status === 0 ? 'Engine 目前無法連線，任務沒有載入。' : `任務載入失敗（${tasks.error?.code ?? 'error'}）。`} />
      ) : phase === 'loading' || !data ? (
        <p className="muted" data-testid="tasks-loading">載入中…</p>
      ) : (
        <>
          {switching ? <p className="pm-result" role="status" data-testid="tasks-loading">載入中…</p> // the old total is not the new conditions'
            : <p className="pm-result" role="status" data-testid="tasks-total" data-count={total}>共 {total} 個任務</p>}
          {total === 0 ? (
            <div className="card pm-empty" data-testid="tasks-empty">
              {filtered ? (
                <>
                  <p>沒有符合的任務。</p>
                  <button type="button" className="secondary" data-testid="tasks-empty-clear" onClick={clearAll}>清除篩選</button>
                </>
              ) : (
                <p className="muted">目前沒有任何任務。任務會在規格核准後建立，可以到「<Link to="/projects" go={go}>專案</Link>」開始。</p>
              )}
            </div>
          ) : (
            <div className={`card pm-list${busy ? ' pm-busy' : ''}`} ref={listRef} aria-busy={busy} data-testid="tasks-list" data-group={shownGroup}
              onKeyDown={onListKey} onFocus={onListFocus} onBlur={onListBlur}>
              <table className="pm-table">
                <thead>
                  <tr><th scope="col">狀態</th><th scope="col" className="pm-title-col">標題</th>
                    {columns.map((c) => <th key={c} scope="col" data-testid="task-col" data-col={c}>{COLUMN_LABEL[c]}</th>)}</tr>
                </thead>
                {sections.map((s) => (
                  <tbody key={s.key}>
                    {shownGroup !== 'none' && (
                      <tr className="pm-group" data-testid="task-group" data-group-key={s.key} data-count={s.count} data-collapsed={collapsed(s.key)}>
                        <th colSpan={span} scope="rowgroup">
                          <button type="button" className="pm-group-btn" data-testid="task-group-toggle" aria-expanded={!collapsed(s.key)}
                            onClick={() => update({ collapsed: toggleValue(view.collapsed, s.key) }, true)}>
                            <span aria-hidden="true">{collapsed(s.key) ? '▸' : '▾'}</span>
                            {shownGroup === 'state' ? <span className={`pill st-${s.key}`} data-testid="task-group-label">{s.label}</span>
                              : <span data-testid="task-group-label">{s.label}</span>}
                            <span className="pm-group-count" data-testid="task-group-count">{s.count}</span>
                            {!collapsed(s.key) && s.rows.length < s.count && <span className="muted small">已載入 {s.rows.length} 個</span>}
                          </button>
                        </th>
                      </tr>
                    )}
                    {!collapsed(s.key) && s.rows.map((t) => (
                      <TaskRow key={t.id} task={t} columns={columns} go={go} tabIndex={t.id === tabStop ? 0 : -1} onFocus={() => setFocusId(t.id)} />
                    ))}
                  </tbody>
                ))}
              </table>
              <div className="pm-foot" data-testid="tasks-foot">
                {!switching && <span data-testid="tasks-shown" data-shown={items.length} data-total={total}>已顯示 {items.length} / {total}</span>}
                {!switching && foot === 'more' && (
                  <button type="button" className="secondary" data-testid="tasks-more" disabled={busy} onClick={loadMore}>{busy ? '載入中…' : '載入更多'}</button>
                )}
                {!switching && foot === 'narrow' && <span data-testid="tasks-narrow">還有 {total - items.length} 個，請用篩選縮小範圍</span>}
                <span className="pm-keys small">J／K 或 ↑／↓ 移動，Enter 開啟</span>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
