// PM-6 Insights: numbers as people read them. Pure functions (tests/web-unit/duration.spec.ts), no React.
import { mergeSearch } from './route';

const DASH = '—';
const MINUTE = 60;
const HOUR = 3_600;
const DAY = 86_400;

/** Seconds → 「不到 1 分」「15 分」「2 小時 10 分」; from 3 days on, whole days (「3 天」). No sample (null) → 「—」. Never seconds. */
export function formatDuration(s: number | null | undefined): string {
  if (s === null || s === undefined || !Number.isFinite(s)) return DASH;
  if (s < MINUTE) return '不到 1 分';
  if (s >= 3 * DAY) return `${Math.round(s / DAY)} 天`;
  const minutes = Math.round(s / MINUTE);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return `${m} 分`;
  return m === 0 ? `${h} 小時` : `${h} 小時 ${m} 分`;
}

/** 0.6667 → 「67%」; null → 「—」 (no sample is not 0% or 100%). */
export function formatRate(r: number | null | undefined): string {
  return r === null || r === undefined || !Number.isFinite(r) ? DASH : `${Math.round(r * 100)}%`;
}

/** An average such as dev attempts per task: one decimal at most; null → 「—」. */
export function formatCount(n: number | null | undefined): string {
  return n === null || n === undefined || !Number.isFinite(n) ? DASH : String(Math.round(n * 10) / 10);
}

/** 「完成任務數」opens the task page (PM-2) filtered by the chosen projects and state DONE. No project = all visible projects. */
export function doneTasksLink(projectIds: string[]): string {
  const q = mergeSearch('', { project_id: projectIds, state: 'DONE' });
  return `/tasks?${q}`;
}
