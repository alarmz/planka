// PM-5: 收件匣. Placeholder from the integrator; the PM-5 work order replaces the body (docs/dev/PM-CONTRACT.md §2).
export function InboxPage({ go }: { go: (p: string) => void }) {
  void go;
  return <section data-testid="inbox-page"><h2>收件匣</h2><p className="muted">尚未完成。</p></section>;
}

/** The unread number next to the nav link; renders nothing when it is 0. */
export function InboxBadge() {
  return null;
}
