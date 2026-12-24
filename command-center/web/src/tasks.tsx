// PM-2 任務頁 (ADR-0028 §3): every task the user may see, across projects — grouped, filtered, sorted, searched.
// Filters, grouping, sorting, the search and the collapsed groups live in the address (viewstate.ts); the chosen columns are a
// personal preference in localStorage. The list re-reads all loaded rows in one request every 5 s (`limit` = rows shown).
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { api, type Agent, type Project } from './api';
import { fmt, Link, STATE_LABEL, usePoll } from './common';
import { ago, CheckList, Chip, ErrorRetry, FilterMenu, Menu, Segmented, SelectField, type FilterFieldDef, type Option } from './controls';
import { useSearch } from './route';
import { FLOW_ORDER } from './stages';
import { CLEAR_FILTERS, COLUMNS, COLUMNS_KEY, FILTER_FIELDS, hasFilters, MAX_ROWS, NONE, NONE_LABEL, PAGE_SIZE, parseColumns, parseView,
  sectionsOf, serializeColumns, SORT_KEYS, tasksQuery, toggleValue, viewParams, type Column, type FilterField, type Group, type Layout,
  type Sort, type SortKey, type TaskItem, type TaskPage, type ViewState } from './viewstate';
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

function readColumns(): Column[] {
  try { return parseColumns(window.localStorage.getItem(COLUMNS_KEY)); } catch { return parseColumns(null); }
}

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

/** The title search: typing waits 300 ms, then replaces the address (one history entry per search, not per keystroke). */
function SearchBox({ value, onCommit }: { value: string; onCommit: (q: string) => void }) {
  const [text, setText] = useState(value);
  const written = useRef(value); // what this box last put in (or took from) the address
  const composing = useRef(false); // an input method is still building the word (注音、倉頡…): do not search half of it
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (value === written.current) return;
    window.clearTimeout(timer.current); // back, a pasted link or 清除全部 changed it from outside
    written.current = value;
    setText(value);
  }, [value]);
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
  const tasks = usePoll(() => api<TaskPage>(query).then((d) => ({ ...d, query, group })), 5000, [query]);
  const projects = usePoll(() => api<{ items: Project[] }>('/projects'), 0, []);
  const agents = usePoll(() => api<{ items: Agent[] }>('/agents'), 0, []);

  const [columns, setColumns] = useState<Column[]>(readColumns);
  const toggleColumn = (c: string) => {
    const next = COLUMNS.filter((x) => (x === c ? !columns.includes(x) : columns.includes(x)));
    setColumns(next);
    try { window.localStorage.setItem(COLUMNS_KEY, serializeColumns(next)); } catch { /* private mode: the choice lasts for this visit */ }
  };

  const data = tasks.data;
  const items = data?.items ?? [];
  const fields: FilterFieldDef[] = useMemo(() => [
    { key: 'project_id', label: '專案', options: [...(projects.data?.items ?? [])].sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'))
      .map((p) => ({ value: p.id, label: p.name })) },
    { key: 'state', label: '狀態', options: FLOW_ORDER.map((s) => ({ value: s, label: STATE_LABEL[s] ?? s })) },
    { key: 'priority', label: '優先度', options: [0, 1, 2, 3, 4].map((p) => ({ value: String(p), label: `P${p}` })) },
    { key: 'agent_id', label: 'Agent', options: [...[...(agents.data?.items ?? [])].sort((a, b) => a.unix_user.localeCompare(b.unix_user))
      .map((a) => ({ value: a.id, label: `${a.unix_user}（${a.id.slice(0, 8)}）` })), { value: NONE, label: NONE_LABEL.agent! }] },
  ], [projects.data, agents.data]);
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
  const busy = data !== undefined && data.query !== query;

  const listRef = useRef<HTMLDivElement>(null);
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
  const span = 2 + columns.length;

  return (
    <section className="pm-page" data-testid="tasks-page">
      <h2>任務</h2>
      <div className="pm-toolbar" data-testid="tasks-toolbar">
        <SearchBox value={view.q} onCommit={(q) => update({ q }, true)} />
        <FilterMenu fields={fields} selected={selected} onToggle={(f, v) => update({ [f]: toggleValue(view[f as FilterField], v) })} />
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
          <button type="button" className="link" data-testid="filter-clear" onClick={() => setSearch(CLEAR_FILTERS)}>清除全部</button>
        </div>
      )}

      {!data && tasks.error ? (
        <ErrorRetry testid="tasks-error" onRetry={tasks.reload}
          text={tasks.error.status === 0 ? 'Engine 目前無法連線，任務沒有載入。' : `任務載入失敗（${tasks.error.code}）。`} />
      ) : !data ? (
        <p className="muted" data-testid="tasks-loading">載入中…</p>
      ) : (
        <>
          <p className="pm-result" role="status" data-testid="tasks-total" data-count={total}>共 {total} 個任務</p>
          {total === 0 ? (
            <div className="card pm-empty" data-testid="tasks-empty">
              {filtered ? (
                <>
                  <p>沒有符合的任務。</p>
                  <button type="button" className="secondary" data-testid="tasks-empty-clear" onClick={() => setSearch(CLEAR_FILTERS)}>清除篩選</button>
                </>
              ) : (
                <p className="muted">目前沒有任何任務。任務會在規格核准後建立，可以到「<Link to="/projects" go={go}>專案</Link>」開始。</p>
              )}
            </div>
          ) : (
            <div className={`card pm-list${busy ? ' pm-busy' : ''}`} ref={listRef} aria-busy={busy} data-testid="tasks-list" data-group={shownGroup}
              onKeyDown={onListKey}>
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
                <span data-testid="tasks-shown" data-shown={items.length} data-total={total}>已顯示 {items.length} / {total}</span>
                {items.length < total && (limit < MAX_ROWS ? (
                  <button type="button" className="secondary" data-testid="tasks-more" disabled={busy}
                    onClick={() => setMore({ key: rowsKey, limit: Math.min(MAX_ROWS, limit + PAGE_SIZE) })}>{busy ? '載入中…' : '載入更多'}</button>
                ) : (
                  <span data-testid="tasks-narrow">還有 {total - items.length} 個，請用篩選縮小範圍</span>
                ))}
                <span className="pm-keys small">J／K 或 ↑／↓ 移動，Enter 開啟</span>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
