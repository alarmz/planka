import { expect, test } from '@playwright/test';
import { isTyping } from '../../web/src/hotkeys';

test('PM8 | single-key shortcuts stay off while a text control has focus', () => {
  for (const tagName of ['INPUT', 'textarea', 'SELECT']) expect(isTyping({ tagName })).toBe(true);
  expect(isTyping({ tagName: 'DIV', isContentEditable: true })).toBe(true);
  expect(isTyping({ tagName: 'DIV' })).toBe(false);
  expect(isTyping({ tagName: 'BUTTON' })).toBe(false);
  expect(isTyping(null)).toBe(false);
});
