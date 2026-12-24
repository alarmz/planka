// PM-6: Insights. Placeholder from the integrator; the PM-6 work order replaces the body (docs/dev/PM-CONTRACT.md §2).
export function InsightsPage({ go }: { go: (p: string) => void }) {
  void go;
  return <section data-testid="insights-page"><h2>Insights</h2><p className="muted">尚未完成。</p></section>;
}
