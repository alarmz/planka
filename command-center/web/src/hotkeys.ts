// PM-8: shared keyboard rules (ADR-0028 §9, docs/dev/PM-CONTRACT.md §4.2). Pure functions only: the listeners live in the
// components (palette.tsx, peek.tsx, tasks.tsx, board.tsx, inbox.tsx). No DOM types, so tests/web-unit can call them without a
// browser; a real KeyboardEvent / HTMLElement fits the structural types below.

/** What the rules read from an element. `closest` / `matches` are optional so a bare `{ tagName }` still works. */
export type KeyTarget = { tagName?: string; isContentEditable?: boolean; closest?: (selector: string) => unknown;
  matches?: (selector: string) => boolean } | null;
/** What the rules read from a keydown event. */
export type KeyLike = { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean; isComposing?: boolean;
  target: KeyTarget | EventTarget | null };

/** True when the event target takes text input, so single-key shortcuts must not fire. */
export function isTyping(target: { tagName?: string; isContentEditable?: boolean } | null): boolean {
  if (!target) return false;
  const tag = (target.tagName ?? '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable === true;
}

const asTarget = (t: KeyLike['target']): Exclude<KeyTarget, null> | null => (t && typeof t === 'object' ? t as Exclude<KeyTarget, null> : null);

/** A single-key shortcut may act on this event: no Ctrl/Cmd/Alt (Shift is allowed: it is how `?` is typed), no input method
 *  still building a word (注音、倉頡…), and the focus is not in a text control. */
export function isSingleKey(e: KeyLike): boolean {
  return !e.ctrlKey && !e.metaKey && !e.altKey && !e.isComposing && !isTyping(asTarget(e.target));
}

/** The shortcuts every page has: Ctrl+K (macOS Cmd+K) opens the command menu, even from a text box; `?` opens the shortcut
 *  sheet, never while typing. */
export function globalShortcut(e: KeyLike): 'palette' | 'help' | null {
  if (e.isComposing) return null;
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') return 'palette';
  if (e.key === '?' && isSingleKey(e)) return 'help';
  return null;
}

const ROW = '[data-task-id]';
const PRESSABLE = 'button, a[href], summary, [role="button"], [role="link"], [role="menuitem"], [role="option"]';
const isPage = (t: Exclude<KeyTarget, null> | null) => !t || ['BODY', 'HTML'].includes((t.tagName ?? '').toUpperCase());
const has = (t: Exclude<KeyTarget, null>, sel: string, self: boolean) => (self ? t.matches?.(sel) === true : !!t.closest?.(sel));

/** Does this key close the preview panel? `inPanel`: the target is inside the panel (the caller asks the DOM).
 *  Esc closes from a list row or board card (anything inside one, e.g. its 預覽 button), from the panel, or from the page.
 *  Space closes from the row or card itself, from the panel's non-pressable parts, or from the page; on a button or link
 *  Space keeps pressing it (README rule 5). Text controls, modifiers and other places (a toolbar menu) are left alone. */
export function peekCloses(e: KeyLike, inPanel: boolean): boolean {
  if (e.key !== 'Escape' && e.key !== ' ' && e.key !== 'Spacebar') return false;
  if (e.shiftKey || !isSingleKey(e)) return false;
  const t = asTarget(e.target);
  if (isPage(t)) return true;
  if (e.key === 'Escape') return inPanel || has(t!, ROW, false);
  if (has(t!, ROW, true)) return true;
  return inPanel && !has(t!, PRESSABLE, true);
}

/** The shortcut sheet (`?`). One list, so the sheet and the tests agree. */
export const SHORTCUTS: { keys: string[]; label: string; where: string }[] = [
  { keys: ['Ctrl', 'K'], label: '開啟指令選單（macOS 用 ⌘ K）', where: '任何頁面' },
  { keys: ['?'], label: '顯示這張快捷鍵說明', where: '任何頁面' },
  { keys: ['J', 'K'], label: '移到下一個／上一個項目', where: '任務清單、收件匣' },
  { keys: ['↓', '↑'], label: '移到下一個／上一個項目', where: '任務清單、收件匣、指令選單' },
  { keys: ['Enter'], label: '開啟目前的項目', where: '任務清單、看板、收件匣、指令選單' },
  { keys: ['Space'], label: '預覽目前的任務（再按一次關閉）', where: '任務清單、看板' },
  { keys: ['Esc'], label: '關閉選單、預覽或對話框', where: '任何頁面' },
  { keys: ['U'], label: '切換已讀／未讀', where: '收件匣' },
];

/** `Ctrl` or `⌘` for this platform (`navigator.platform`). */
export function modKeyLabel(platform: string): 'Ctrl' | '⌘' {
  return /mac|iphone|ipad|ipod/i.test(platform) ? '⌘' : 'Ctrl';
}

/** The next active index in a list of `n` (wrapping); -1 when the list is empty. */
export function moveIndex(i: number, n: number, delta: 1 | -1): number {
  if (n <= 0) return -1;
  if (i < 0) return delta > 0 ? 0 : n - 1;
  return (i + delta + n) % n;
}
