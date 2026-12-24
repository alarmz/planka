// PM-2: 任務頁. Placeholder from the integrator; the PM-2 work order replaces the body (docs/dev/PM-CONTRACT.md §2).
export function TasksPage({ go }: { go: (p: string) => void }) {
  void go;
  return <section data-testid="tasks-page"><h2>任務</h2><p className="muted">尚未完成。</p></section>;
}
