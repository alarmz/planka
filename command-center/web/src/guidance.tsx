// PM-9: 專案的 Agent 指引. Placeholder from the integrator; the PM-9 work order replaces the body (docs/dev/PM-CONTRACT.md §2).
import { Crumb } from './common';

export function GuidancePage({ projectId, go }: { projectId: string; go: (p: string) => void }) {
  return <section data-testid="guidance-page"><Crumb projectId={projectId} go={go} trail={[{ label: 'Agent 指引' }]} tab="guidance" /><p className="muted">尚未完成。</p></section>;
}
