// PM-7: 專案的里程碑與健康度. Placeholder from the integrator; the PM-7 work order replaces the body (docs/dev/PM-CONTRACT.md §2).
import { Crumb } from './common';

export function MilestonesPage({ projectId, go }: { projectId: string; go: (p: string) => void }) {
  return <section data-testid="milestones-page"><Crumb projectId={projectId} go={go} trail={[{ label: '里程碑' }]} tab="milestones" /><p className="muted">尚未完成。</p></section>;
}
