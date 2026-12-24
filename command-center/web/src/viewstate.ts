// PM-2 (ADR-0028 §3): the task page's state ↔ the query string, as pure functions (tests/web-unit/viewstate.spec.ts).
// The address is the only place this state lives, so reload, back and a pasted link show the same screen. PM-3 (board) and
// PM-4 (saved views) use the same keys: project_id state priority agent_id milestone_id q sort group layout collapsed.
// This file imports no .tsx and no CSS: the tests project (tsconfig.json at the root) has no JSX setting.
import type { Task } from './api';
import { mergeSearch } from './route';
import { FLOW_ORDER } from './stages';

export const FILTER_FIELDS = ['project_id', 'state', 'priority', 'agent_id', 'milestone_id'] as const;
export type FilterField = typeof FILTER_FIELDS[number];
export const SORT_KEYS = ['updated_at', 'created_at', 'priority', 'state'] as const;
export type SortKey = typeof SORT_KEYS[number];
/** The PM-1 `sort` value as it is: a leading `-` reverses. */
export type Sort = SortKey | `-${SortKey}`;
export const GROUPS = ['state', 'project', 'agent', 'priority', 'milestone', 'none'] as const;
export type Group = typeof GROUPS[number];
export const LAYOUTS = ['list', 'board'] as const;
export type Layout = typeof LAYOUTS[number];

export type ViewState = Record<FilterField, string[]> & { q: string; sort: Sort; group: Group; layout: Layout; collapsed: string[] };
export const DEFAULT_VIEW: ViewState = { project_id: [], state: [], priority: [], agent_id: [], milestone_id: [], q: '', sort: 'updated_at',
  group: 'state', layout: 'list', collapsed: [] };

/** What PM-1 adds to a task (PM-CONTRACT §3.2). */
export type TaskItem = Task & { project_name: string; agent_id: string | null; agent_unix_user: string | null; milestone_id: string | null;
  created_at?: string | null };
export type TaskGroup = { key: string; label: string; count: number };
export type TaskPage = { items: TaskItem[]; next_cursor: string | null; total: number; groups?: TaskGroup[] };
export type Section = TaskGroup & { rows: TaskItem[] };

export const PAGE_SIZE = 50;
export const MAX_ROWS = 200; // PM-1's largest limit; past it the page asks for a narrower filter
export const NONE = 'none';
export const NONE_LABEL: Partial<Record<Group, string>> = { agent: '未指定', milestone: '沒有里程碑' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATES: readonly string[] = FLOW_ORDER;
const VALID: Record<FilterField, (v: string) => boolean> = {
  project_id: (v) => UUID.test(v),
  state: (v) => STATES.includes(v),
  priority: (v) => /^[0-4]$/.test(v),
  agent_id: (v) => v === NONE || UUID.test(v),
  milestone_id: (v) => v === NONE || UUID.test(v),
};
/** What PM-1 accepts as `q`: 1–100 characters, no NUL. Anything else would be answered 400 on every refresh. */
const validSearch = (q: string): boolean => q.length >= 1 && q.length <= 100 && !q.includes('\u0000');
const uniq = (xs: string[]) => [...new Set(xs)];
const oneOf = <T extends string>(allowed: readonly T[], v: string | null, fallback: T): T => (allowed.includes(v as T) ? (v as T) : fallback);

/** Query string → state. Anything unknown or invalid is dropped, never an error: a pasted or old link still opens. */
export function parseView(search: string): ViewState {
  const p = new URLSearchParams(search);
  const filters = Object.fromEntries(FILTER_FIELDS.map((f) => [f, uniq(p.getAll(f).filter(VALID[f]))])) as Record<FilterField, string[]>;
  const q = (p.get('q') ?? '').trim();
  const sort = p.get('sort') ?? '';
  const group = oneOf(GROUPS, p.get('group'), DEFAULT_VIEW.group);
  return {
    ...filters,
    q: validSearch(q) ? q : '',
    sort: (SORT_KEYS as readonly string[]).includes(sort.replace(/^-/, '')) ? (sort as Sort) : DEFAULT_VIEW.sort,
    group,
    layout: oneOf(LAYOUTS, p.get('layout'), DEFAULT_VIEW.layout),
    collapsed: group === 'none' ? [] : uniq(p.getAll('collapsed').filter((k) => k !== '' && k.length <= 64)),
  };
}

/** State → a patch for `useSearch()`/`mergeSearch`: every key of the view; a default or empty value removes its key. */
export function viewParams(v: ViewState): Record<string, string | string[] | null> {
  return {
    ...Object.fromEntries(FILTER_FIELDS.map((f) => [f, v[f]])),
    q: v.q || null,
    sort: v.sort === DEFAULT_VIEW.sort ? null : v.sort,
    group: v.group === DEFAULT_VIEW.group ? null : v.group,
    layout: v.layout === DEFAULT_VIEW.layout ? null : v.layout,
    collapsed: v.group === 'none' ? null : v.collapsed,
  };
}

export const viewToSearch = (v: ViewState): string => mergeSearch('', viewParams(v));

/** 「清除全部」: filters and the search go, grouping and sorting stay. */
export const CLEAR_FILTERS: Record<string, null> = { project_id: null, state: null, priority: null, agent_id: null, milestone_id: null, q: null };

export const hasFilters = (v: ViewState): boolean => v.q !== '' || FILTER_FIELDS.some((f) => v[f].length > 0);

export const toggleValue = (list: string[], value: string): string[] => (list.includes(value) ? list.filter((x) => x !== value) : [...list, value]);

/** The view's sort as PM-1's `sort`. 「最近更新」 is the API default (`-updated_at`, newest first: FIX-W1), so nothing is sent
 *  for it and its reverse is the ascending `updated_at`. The other keys mean the same on both sides. */
function apiSort(sort: Sort): string | null {
  if (sort === 'updated_at') return null;
  return sort === '-updated_at' ? 'updated_at' : sort;
}

/** The PM-1 request for this view. `limit` is the number of rows to show: a refresh re-reads them in one request. */
export function tasksQuery(v: ViewState, limit: number): string {
  const p = new URLSearchParams();
  for (const f of FILTER_FIELDS) v[f].forEach((x) => p.append(f, x));
  if (validSearch(v.q)) p.set('q', v.q);
  const sort = apiSort(v.sort);
  if (sort) p.set('sort', sort);
  if (v.group !== 'none') p.set('group_by', v.group);
  p.set('limit', String(Math.min(MAX_ROWS, Math.max(1, Math.trunc(limit)))));
  return `/tasks?${p.toString()}`;
}

/** What the list area shows. A result belongs to the conditions (filters, search, sort) it was read with:
 *  - same conditions → `ready`, also when a refresh failed (the list stays, the shared warning says so);
 *  - other conditions, their request failed → `error` (the old rows are not an answer to the new question);
 *  - other conditions, request on its way → `switching` (old rows dimmed and marked as loading, so the page does not jump),
 *    or `loading` when there is nothing to keep. `shown`/`wanted` are `tasksQuery` without grouping and paging. */
export type ListPhase = 'loading' | 'error' | 'ready' | 'switching';
export function listPhase(s: { shown: string | null; wanted: string; failed: boolean; total?: number }): ListPhase {
  if (s.shown === s.wanted) return 'ready';
  if (s.failed) return 'error';
  return s.shown !== null && (s.total ?? 0) > 0 ? 'switching' : 'loading';
}

/** Under the list: nothing more to load, 「載入更多」, or the hint to narrow the filter. `loadedLimit` is the `limit` of the
 *  request that produced the rows on screen, so a failed 150 → 200 keeps 「載入更多」 instead of claiming the cap was reached. */
export function footMode(loaded: number, total: number, loadedLimit: number): 'done' | 'more' | 'narrow' {
  if (loaded >= total) return 'done';
  return loadedLimit >= MAX_ROWS ? 'narrow' : 'more';
}

/** The 專案 choices: `/projects` (the newest 200, with or without tasks) plus every project that has a task the user may see
 *  (`groups` of `GET /tasks?group_by=project`, the whole result), so a project past the 200th can still be picked. By name. */
export function projectOptions(projects: { id: string; name: string }[], groups: TaskGroup[] | undefined): { value: string; label: string }[] {
  const byId = new Map(projects.map((p) => [p.id, p.name]));
  for (const g of groups ?? []) if (!byId.has(g.key)) byId.set(g.key, g.label || g.key);
  return [...byId].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label, 'zh-Hant'));
}

/** The group a task belongs to; the same keys PM-1 returns in `groups`. */
export function groupKey(group: Group, t: TaskItem): string {
  if (group === 'state') return t.state;
  if (group === 'project') return t.project_id;
  if (group === 'priority') return String(t.priority);
  if (group === 'agent') return t.agent_id ?? NONE;
  if (group === 'milestone') return t.milestone_id ?? NONE;
  return '';
}

function groupLabel(group: Group, g: TaskGroup, stateLabel: Record<string, string>): string {
  if (group === 'state') return stateLabel[g.key] ?? (g.label || g.key);
  if (group === 'priority') return `P${g.key}`;
  return g.label || (g.key === NONE ? NONE_LABEL[group] ?? g.key : g.key);
}

/** States in flow order, priority high (P0) to low, the rest by name with "none" last. Returns a new, labelled list.
 *  `stateLabel` is the page's `STATE_LABEL`, so a state reads the same here as on every other page. */
export function orderGroups(group: Group, groups: TaskGroup[], stateLabel: Record<string, string> = {}): TaskGroup[] {
  const out = groups.map((g) => ({ ...g, label: groupLabel(group, g, stateLabel) }));
  const flow = (k: string) => { const i = STATES.indexOf(k); return i < 0 ? STATES.length : i; };
  if (group === 'state') return out.sort((a, b) => flow(a.key) - flow(b.key));
  if (group === 'priority') return out.sort((a, b) => Number(a.key) - Number(b.key));
  return out.sort((a, b) => Number(a.key === NONE) - Number(b.key === NONE) || a.label.localeCompare(b.label, 'zh-Hant'));
}

/** Loaded rows under their group headers. Header counts are the server's (the whole result, not the loaded rows); a row whose
 *  group the server did not list still gets a header, so nothing loaded is ever hidden. */
export function sectionsOf(group: Group, items: TaskItem[], groups: TaskGroup[] | undefined, total = items.length,
  stateLabel: Record<string, string> = {}): Section[] {
  if (group === 'none') return [{ key: '', label: '', count: total, rows: items }];
  const rows = new Map<string, TaskItem[]>();
  for (const t of items) {
    const k = groupKey(group, t);
    rows.set(k, [...(rows.get(k) ?? []), t]);
  }
  const all = [...(groups ?? [])];
  for (const [k, list] of rows) {
    if (all.some((g) => g.key === k)) continue;
    const label = group === 'project' ? list[0].project_name : group === 'agent' ? list[0].agent_unix_user ?? '' : '';
    all.push({ key: k, label, count: list.length });
  }
  return orderGroups(group, all, stateLabel).map((g) => ({ ...g, rows: rows.get(g.key) ?? [] }));
}

// ------------------------------------------------------------------ relative time (exported to pages through controls.tsx)
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

/** Relative time for lists: 剛剛 / 3 分鐘前 / 2 小時前 / 昨天 / 3 天前; the date after 7 days. Pair it with `title={fmt(ts)}`. */
export function ago(ts: string | null | undefined, now: number = Date.now()): string {
  const t = ts ? Date.parse(ts) : NaN;
  if (Number.isNaN(t)) return '—';
  const d = now - t;
  if (d < MIN) return '剛剛'; // also a timestamp slightly ahead of this clock
  if (d < HOUR) return `${Math.floor(d / MIN)} 分鐘前`;
  if (d < DAY) return `${Math.floor(d / HOUR)} 小時前`;
  const days = Math.floor(d / DAY);
  if (days === 1) return '昨天';
  if (days <= 7) return `${days} 天前`;
  return new Date(t).toLocaleDateString('zh-TW');
}

// ------------------------------------------------------------------ columns (a personal preference: localStorage, not the address)
export const COLUMNS = ['project', 'agent', 'priority', 'updated_at', 'created_at', 'capability', 'wait_reason'] as const;
export type Column = typeof COLUMNS[number];
export const DEFAULT_COLUMNS: Column[] = ['project', 'agent', 'priority', 'updated_at'];
export const COLUMNS_KEY = 'cc.pm.tasks.columns';
/** Where one user's column choice is stored (only column names). Null while the signed-in user is not known: nothing is read
 *  or written then, so two accounts in one browser never share or overwrite each other's choice. */
export const columnsKey = (username: string | null | undefined): string | null => (username ? `${COLUMNS_KEY}:${username}` : null);

export function parseColumns(raw: string | null): Column[] {
  if (raw === null) return [...DEFAULT_COLUMNS];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? COLUMNS.filter((c) => v.includes(c)) : [...DEFAULT_COLUMNS];
  } catch {
    return [...DEFAULT_COLUMNS];
  }
}

export const serializeColumns = (cols: Column[]): string => JSON.stringify(COLUMNS.filter((c) => cols.includes(c)));
