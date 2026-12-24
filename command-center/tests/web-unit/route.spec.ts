// ADR-0028 §3: page state lives in the query string.
import { expect, test } from '@playwright/test';
import { mergeSearch } from '../../web/src/route';

test('mergeSearch sets, repeats and removes keys in a stable order', () => {
  expect(mergeSearch('', { state: ['RUNNING', 'READY'], q: 'login' })).toBe('q=login&state=RUNNING&state=READY');
  expect(mergeSearch('q=login&state=RUNNING', { state: [], q: null })).toBe('');
  expect(mergeSearch('b=2&a=1', { c: '3' })).toBe('a=1&b=2&c=3');
  expect(mergeSearch('a=1', { a: '' })).toBe('');
});
