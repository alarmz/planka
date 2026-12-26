// PM-6 Insights (ADR-0028 §7): where work waits, how agents do, how smooth the flow is. Numbers come from GET /insights;
// the page only formats them (web/src/duration.ts). Filters live in the URL: project_id (repeatable) and days (7 | 30 | 90).
import { useEffect, useRef, useState } from 'react';
import { api, type ApiError, type Project } from './api';
import { fmt, usePoll } from './common';
import { doneTasksLink, formatCount, formatDone, formatDuration, formatRate, readAllProjects } from './duration';
import { useSearch } from './route';
import './pm-insights.css';

export type InsightsStage = { stage: string; label: string; median_s: number | null; samples: number };
export type InsightsAgent = { agent_id: string; unix_user: string; provider: string; dev: { attempts: number; succeeded: number };
  review: { attempts: number; accept: number }; validation: { attempts: number; pass: number }; failures: Record<string, number> };
export type Insights = {
  range: { from: string; to: string };
  summary: { done: number; lead_time_median_s: number | null; first_pass_rate: number | null; avg_dev_attempts: number | null;
    ci_failure_rate: number | null };
  stages: InsightsStage[];
  agents: InsightsAgent[];
  waiting_on_people: { approval_median_s: number | null; merge_approval_median_s: number | null; question_answer_median_s: number | null };
};

const DAY_CHOICES = ['7', '30', '90'] as const;
const DEFAULT_DAYS = '30';
const POLL_MS = 30_000; // the numbers move slowly and the query reads a whole period: no need for the 5 s list cadence

/** The stage whose median is the longest (ties: the first in flow order); none when no stage has a positive time. */
function longestStage(stages: InsightsStage[]): string | null {
  let best: InsightsStage | null = null;
  for (const s of stages) if (s.median_s !== null && s.median_s > 0 && (best === null || s.median_s > (best.median_s ?? 0))) best = s;
  return best?.stage ?? null;
}

function topFailure(failures: Record<string, number>): string {
  const [key, n] = Object.entries(failures).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0] ?? [];
  return key ? `${key}（${n} 次）` : '—';
}

export function InsightsPage({ go }: { go: (p: string) => void }) {
  const [search, setSearch] = useSearch();
  const rawDays = search.get('days') ?? '';
  const days = (DAY_CHOICES as readonly string[]).includes(rawDays) ? rawDays : DEFAULT_DAYS;
  const selected = search.getAll('project_id');
  const query = new URLSearchParams();
  selected.forEach((p) => query.append('project_id', p));
  query.set('days', days);
  const key = query.toString();

  // every page of the visible projects (PM-R6 #4); read once, like the other project pickers
  const projects = usePoll(() => readAllProjects((path) => api<{ items: Project[]; next_cursor?: string | null }>(path)), 0, []);

  return (
    <section data-testid="insights-page" className="ins">
      <header className="ins-head">
        <div>
          <h2>Insights</h2>
          <p className="muted small">從系統已記錄的事件即時計算。</p>
        </div>
        <div className="ins-filters">
          <ProjectFilter projects={projects.data} error={projects.error} reload={projects.reload} selected={selected}
            onChange={(ids) => setSearch({ project_id: ids })} />
          <div className="ins-days" role="group" aria-label="期間">
            {DAY_CHOICES.map((d) => (
              <button key={d} type="button" className={d === days ? 'on' : 'secondary'} aria-pressed={d === days} data-testid={`insights-days-${d}`}
                onClick={() => setSearch({ days: d })}>{d} 天</button>
            ))}
          </div>
        </div>
      </header>
      {/* keyed by the query: numbers of one filter never show under another (PM-R6 #2). The same query keeps its data while it
          refreshes (shared warning on a failed refresh); a new query starts from「載入中」or its own error and retry. */}
      <Report key={key} query={key} days={days} selected={selected} setSearch={setSearch} go={go} />
    </section>
  );
}

function Report({ query, days, selected, setSearch, go }: { query: string; days: string; selected: string[];
  setSearch: ReturnType<typeof useSearch>[1]; go: (p: string) => void }) {
  const res = usePoll(() => api<Insights>(`/insights?${query}`), POLL_MS, [query]);
  const data = res.data;
  if (data === undefined) return res.error ? <LoadError error={res.error} retry={res.reload} /> : <Skeleton />;
  return (
    <div className="ins-body">
      <p className="muted small" data-testid="insights-range">期間：{fmt(data.range.from)} – {fmt(data.range.to)}</p>
      {data.summary.done === 0 && (
        <div className="ins-empty card" data-testid="insights-empty">
          <strong>這段期間沒有完成的任務。</strong>
          <span className="muted">
            {days !== '90' ? <>試試<button type="button" className="link" data-testid="insights-empty-longer" onClick={() => setSearch({ days: '90' })}>看 90 天</button>
              {selected.length > 0 && <>或<button type="button" className="link" data-testid="insights-empty-clear" onClick={() => setSearch({ project_id: [] })}>清除專案篩選</button></>}。</>
              : selected.length > 0 ? <button type="button" className="link" data-testid="insights-empty-clear" onClick={() => setSearch({ project_id: [] })}>清除專案篩選</button>
                : '任務完成後，數字會出現在這裡。'}
          </span>
        </div>
      )}
      <Summary data={data} selected={selected} go={go} />
      <Stages stages={data.stages} />
      <Waiting w={data.waiting_on_people} />
      <Agents agents={data.agents} />
    </div>
  );
}

function Skeleton() {
  return (
    <div className="ins-body" data-testid="insights-loading" aria-busy="true">
      <p className="muted">載入中…</p>
      <div className="ins-stats">{Array.from({ length: 5 }, (_, i) => <div key={i} className="ins-stat card ins-skeleton" />)}</div>
    </div>
  );
}

function LoadError({ error, retry }: { error: ApiError; retry: () => void }) {
  const msg = error.status === 0 ? 'Engine 目前無法連線。' : error.status === 400 ? '篩選條件不正確。' : `載入失敗（${error.code}）。`;
  return (
    <div className="banner error ins-error" role="alert" data-testid="insights-error">
      {msg} <button type="button" className="secondary" data-testid="insights-retry" onClick={retry}>重試</button>
    </div>
  );
}

function Stat({ metric, label, value, note }: { metric: string; label: string; value: string; note: string }) {
  return (
    <div className="ins-stat card" data-testid="insights-stat" data-metric={metric}>
      <span className="ins-stat-label">{label}</span>
      <strong className="ins-stat-value" data-testid="insights-stat-value">{value}</strong>
      <span className="muted small">{note}</span>
    </div>
  );
}

function Summary({ data, selected, go }: { data: Insights; selected: string[]; go: (p: string) => void }) {
  const s = data.summary;
  const to = doneTasksLink(selected);
  return (
    <div className="ins-stats">
      <a href={to} className="ins-stat-link" data-testid="insights-done-link"
        aria-label={s.done === 0 ? '完成任務數：這段期間沒有，開啟任務頁' : `完成任務數 ${s.done}，查看這些任務`}
        onClick={(e) => { e.preventDefault(); go(to); }}>
        <Stat metric="done" label="完成任務數 ›" value={formatDone(s.done)} note="期間內變成「完成」的任務" />
      </a>
      <Stat metric="lead_time" label="Lead time 中位數" value={formatDuration(s.lead_time_median_s)} note="從建立到完成" />
      <Stat metric="first_pass" label="一次通過率" value={formatRate(s.first_pass_rate)} note="開發只成功一次，且審查、驗證沒有退回" />
      <Stat metric="avg_dev" label="平均開發次數" value={formatCount(s.avg_dev_attempts)} note="每個完成的任務成功的開發次數" />
      <Stat metric="ci_failure" label="CI 失敗率" value={formatRate(s.ci_failure_rate)} note="期間內結束的 pipeline 中失敗的比例" />
    </div>
  );
}

function Stages({ stages }: { stages: InsightsStage[] }) {
  const longest = longestStage(stages);
  const max = Math.max(0, ...stages.map((s) => s.median_s ?? 0));
  return (
    <section className="ins-section card" aria-labelledby="ins-stages-title">
      <h3 id="ins-stages-title">各階段時間</h3>
      <p className="muted small">每個任務在該階段所有狀態的時間加總（含來回重做），取中位數。「復原中」算在它之前的階段；「需處理」「取消中」不算。</p>
      <ul className="ins-bars">
        {stages.map((s) => {
          const on = s.stage === longest;
          const width = s.median_s !== null && max > 0 ? Math.max(2, Math.round((s.median_s / max) * 100)) : 0;
          return (
            <li key={s.stage} className={on ? 'ins-bar-row longest' : 'ins-bar-row'} data-testid="insights-stage" data-stage={s.stage}
              data-longest={on ? 'true' : 'false'}>
              <span className="ins-bar-label">{s.label}</span>
              <span className="ins-bar-track" aria-hidden="true">
                <span className="ins-bar" data-testid="insights-stage-bar" style={{ width: `${width}%` }} />
              </span>
              <span className="ins-bar-text">
                <span data-testid="insights-stage-value">{s.median_s === null ? '—' : `中位數 ${formatDuration(s.median_s)}・${s.samples} 筆`}</span>
                {on && <span className="ins-longest" data-testid="insights-stage-longest">最久</span>}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Waiting({ w }: { w: Insights['waiting_on_people'] }) {
  const items: [string, string, number | null, string][] = [
    ['approval', '核准', w.approval_median_s, '待核准 → 核准'],
    ['merge_approval', '核准合併', w.merge_approval_median_s, '等待合併 → 核准合併'],
    ['question', '回答提問', w.question_answer_median_s, '提問 → 回答'],
  ];
  return (
    <section className="ins-section" aria-labelledby="ins-wait-title">
      <h3 id="ins-wait-title">等人的時間（中位數）</h3>
      <div className="ins-waits">
        {items.map(([k, label, v, note]) => (
          <div key={k} className="ins-wait card" data-testid="insights-wait" data-kind={k}>
            <span className="ins-stat-label">{label}</span>
            <strong className="ins-wait-value" data-testid="insights-wait-value">{formatDuration(v)}</strong>
            <span className="muted small">{note}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function Agents({ agents }: { agents: InsightsAgent[] }) {
  return (
    <section className="ins-section" aria-labelledby="ins-agents-title">
      <h3 id="ins-agents-title">Agent</h3>
      <p className="muted small">期間內結束的 attempt。只顯示次數：資料少的時候百分比會誤導。</p>
      <div className="ins-table-wrap card">
        <table className="table" data-testid="insights-agents">
          <thead>
            <tr><th scope="col">Agent</th><th scope="col">Provider</th><th scope="col">開發（成功／次數）</th><th scope="col">審查（通過／次數）</th>
              <th scope="col">驗證（通過／次數）</th><th scope="col">最常見的失敗原因</th></tr>
          </thead>
          <tbody>
            {agents.length === 0 ? (
              <tr><td colSpan={6} className="muted" data-testid="insights-agents-empty">這段期間沒有結束的 attempt。</td></tr>
            ) : agents.map((a) => (
              <tr key={a.agent_id} data-testid="insights-agent" data-agent-id={a.agent_id}>
                <td><code>{a.unix_user}</code></td>
                <td>{a.provider}</td>
                <td data-testid="insights-agent-dev">{a.dev.succeeded} / {a.dev.attempts}</td>
                <td data-testid="insights-agent-review">{a.review.accept} / {a.review.attempts}</td>
                <td data-testid="insights-agent-validation">{a.validation.pass} / {a.validation.attempts}</td>
                <td data-testid="insights-agent-failure">{topFailure(a.failures)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** Multi-select of the visible projects. None checked = every project the user can see. Esc closes and returns focus to the
 *  trigger; focus leaving the whole widget (Tab past the last item, a click elsewhere) closes it, so Esc is never stranded.
 *  The options failing to load shows an error and a retry inside the menu; after a retry focus stays in the menu. */
function ProjectFilter({ projects, error, reload, selected, onChange }: { projects?: Project[]; error?: ApiError; reload: () => void;
  selected: string[]; onChange: (ids: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const retriedError = useRef<ApiError | undefined>(undefined); // the failure being retried: only a newer one ends the retry
  const btn = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);
  const answered = projects !== undefined || (error !== undefined && error !== retriedError.current);
  const refocus = useRef(false);
  useEffect(() => { // a retry answered: show its result, then (next effect) move focus into it
    if (!retrying || !answered) return;
    refocus.current = panel.current?.contains(document.activeElement) ?? false;
    setRetrying(false);
  }, [retrying, answered]);
  useEffect(() => { // after the render that shows the options (or the retry button again): focus the first of them
    if (retrying || !refocus.current) return;
    refocus.current = false;
    (panel.current?.querySelector('input, button') as HTMLElement | null)?.focus();
  });
  const retry = () => {
    panel.current?.focus(); // the retry button is about to unmount: keep focus inside the menu meanwhile
    retriedError.current = error;
    setRetrying(true);
    reload();
  };
  const names = new Map((projects ?? []).map((p) => [p.id, p.name]));
  const label = selected.length === 0 ? '全部專案' : selected.length === 1 ? (names.get(selected[0]) ?? '1 個專案') : `${selected.length} 個專案`;
  const toggle = (id: string) => onChange(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  return (
    <div className="ins-menu" ref={box}
      onKeyDown={(e) => { if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false); btn.current?.focus(); } }}
      onBlur={(e) => { if (open && e.relatedTarget instanceof Node && !e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}>
      <button type="button" ref={btn} className="secondary" aria-haspopup="true" aria-expanded={open} data-testid="insights-project-filter"
        onClick={() => setOpen((o) => !o)}>專案：{label} ▾</button>
      {open && (
        <div className="ins-menu-panel card" role="group" aria-label="選擇專案" data-testid="insights-project-menu" ref={panel} tabIndex={-1}>
          {projects === undefined ? (
            error && !retrying ? (
              <div className="ins-menu-error" role="alert" data-testid="insights-project-error">
                <span>{error.status === 0 ? 'Engine 目前無法連線。' : `專案清單載入失敗（${error.code}）。`}</span>
                <button type="button" className="secondary" data-testid="insights-project-retry" onClick={retry}>重試</button>
              </div>
            ) : <p className="muted small">載入中…</p>
          ) : projects.length === 0 ? <p className="muted small">沒有可以查看的專案。</p> : (
            projects.map((p) => (
              <label key={p.id} className="ins-menu-item">
                <input type="checkbox" checked={selected.includes(p.id)} onChange={() => toggle(p.id)} data-testid="insights-project-option"
                  data-project-id={p.id} />
                <span>{p.name}</span>
              </label>
            ))
          )}
          {selected.length > 0 && (
            <button type="button" className="link ins-menu-clear" data-testid="insights-project-clear" onClick={() => onChange([])}>清除，看全部專案</button>
          )}
        </div>
      )}
    </div>
  );
}
