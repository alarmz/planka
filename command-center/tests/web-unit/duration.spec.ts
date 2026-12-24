// PM-6 Insights: time and rate formatting, and the link from「完成任務數」to the task page (pure functions, no browser).
import { expect, test } from '@playwright/test';
import { doneTasksLink, formatDuration, formatRate, formatCount } from '../../web/src/duration';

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
