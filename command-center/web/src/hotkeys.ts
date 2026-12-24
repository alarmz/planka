// PM-8: shared keyboard rules. Minimal version from the integrator; the X4 work package extends it (docs/dev/PM-CONTRACT.md §4.2).

/** True when the event target takes text input, so single-key shortcuts must not fire. */
export function isTyping(target: { tagName?: string; isContentEditable?: boolean } | null): boolean {
  if (!target) return false;
  const tag = (target.tagName ?? '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable === true;
}
