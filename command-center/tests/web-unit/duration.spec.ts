// PM-6 Insights: time and rate formatting, and the link from「完成任務數」to the task page (pure functions, no browser).
import { expect, test } from '@playwright/test';
import { doneTasksLink, formatDuration, formatRate, formatCount, formatDone, readAllProjects } from '../../web/src/duration';

test('PM6-R13 formatDuration: people units, never seconds', () => {
  expect(formatDuration(59)).toBe('不到 1 分');
  expect(formatDuration(0)).toBe('不到 1 分');
  expect(formatDuration(900)).toBe('15 分');
  expect(formatDuration(7_800)).toBe('2 小時 10 分');
  expect(formatDuration(7_200)).toBe('2 小時');
  expect(formatDuration(3_600 * 26 + 60 * 5)).toBe('26 小時 5 分');
  expect(formatDuration(3 * 86_400)).toBe('3 天');
  expect(formatDuration(3 * 86_400 + 3_600 * 5)).toBe('3 天');
  expect(formatDuration(10 * 86_400 + 3_600 * 13)).toBe('11 天');
});

test('PM6-R13 / PM6-R10 formatDuration of no sample is a dash', () => {
  expect(formatDuration(null)).toBe('—');
  expect(formatDuration(undefined)).toBe('—');
});

test('PM6-R10 rates and counts: null is a dash, not 0 or 100%', () => {
  expect(formatRate(null)).toBe('—');
  expect(formatRate(0.6667)).toBe('67%');
  expect(formatRate(0)).toBe('0%');
  expect(formatRate(1)).toBe('100%');
  expect(formatCount(null)).toBe('—');
  expect(formatCount(1.5)).toBe('1.5');
  expect(formatCount(1.456)).toBe('1.5');
  expect(formatCount(2)).toBe('2');
});

test('PM6-R12 the「完成任務數」link opens the task page filtered by the chosen projects and DONE', () => {
  expect(doneTasksLink([])).toBe('/tasks?state=DONE');
  expect(doneTasksLink(['p1'])).toBe('/tasks?project_id=p1&state=DONE');
  expect(doneTasksLink(['p1', 'p2'])).toBe('/tasks?project_id=p1&project_id=p2&state=DONE');
});

// ---------------------------------------------------------------- FIX-W6 (docs/dev/reviews/PM-R6.result.md)
test('PM6-R10 the done count of an empty period is a dash (the API keeps the integer 0)', () => {
  expect(formatDone(0)).toBe('—');
  expect(formatDone(1)).toBe('1');
  expect(formatDone(12)).toBe('12');
});

type Page = { items: number[]; next_cursor?: string | null };

test('PM-R6 #4 project options: every page is read by following next_cursor', async () => {
  const pages = new Map<string, Page>([
    ['/projects', { items: [1, 2], next_cursor: 'c1' }],
    ['/projects?cursor=c1', { items: [3], next_cursor: 'c 2' }],
    ['/projects?cursor=c+2', { items: [4], next_cursor: null }],
  ]);
  const asked: string[] = [];
  const got = await readAllProjects(async (path: string) => { asked.push(path); return pages.get(path)!; });
  expect(got).toEqual([1, 2, 3, 4]);
  expect(asked).toEqual(['/projects', '/projects?cursor=c1', '/projects?cursor=c+2']);
});

test('PM-R6 #4 project options: one page when next_cursor is null or missing; a repeated cursor stops', async () => {
  let n = 0;
  expect(await readAllProjects(async (): Promise<Page> => { n++; return { items: [1], next_cursor: null }; })).toEqual([1]);
  expect(n).toBe(1);
  expect(await readAllProjects(async (): Promise<Page> => ({ items: [2] }))).toEqual([2]);
  let loops = 0;
  const looped = await readAllProjects(async (): Promise<Page> => { loops++; return { items: [loops], next_cursor: 'same' }; });
  expect(loops, 'the same cursor twice: stop instead of asking forever').toBe(2);
  expect(looped).toEqual([1, 2]);
});
