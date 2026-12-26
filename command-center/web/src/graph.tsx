// Project dependency graph (SPEC §3.3, ADR-0012 §4, §6): layered SVG + an equivalent, keyboard-usable table.
import { api, type Graph } from './api';
import { Crumb, Denied, Link, STATE_LABEL, usePoll } from './common';

const W = 190;
const H = 54;
const GX = 70;
const GY = 22;

function layers(g: Graph): Map<string, number> {
  const pre = new Map<string, string[]>();
  for (const e of g.edges) pre.set(e.task_id, [...(pre.get(e.task_id) ?? []), e.prerequisite_id]);
  const depth = new Map<string, number>();
  const visit = (id: string, stack: Set<string>): number => {
    if (depth.has(id)) return depth.get(id)!;
    if (stack.has(id)) return 0; // defensive: the server never stores a cycle
    stack.add(id);
    const d = Math.max(-1, ...(pre.get(id) ?? []).map((p) => visit(p, stack))) + 1;
    stack.delete(id);
    depth.set(id, d);
    return d;
  };
  for (const n of g.nodes) visit(n.id, new Set());
  return depth;
}

export function GraphPage({ projectId, go }: { projectId: string; go: (p: string) => void }) {
  const { data, error } = usePoll(() => api<Graph>(`/projects/${projectId}/graph`), 3000, [projectId]);
  if (error && !data) return <Denied error={error} />;
  if (!data) return <p className="muted">載入中…</p>;
  const depth = layers(data);
  const cols = new Map<number, string[]>();
  for (const n of data.nodes) cols.set(depth.get(n.id) ?? 0, [...(cols.get(depth.get(n.id) ?? 0) ?? []), n.id]);
  const pos = new Map<string, { x: number; y: number }>();
  for (const [c, ids] of cols) ids.forEach((id, r) => pos.set(id, { x: 10 + c * (W + GX), y: 10 + r * (H + GY) }));
  const width = 20 + Math.max(1, cols.size) * (W + GX);
  const height = 20 + Math.max(1, ...[...cols.values()].map((v) => v.length)) * (H + GY);
  const title = new Map(data.nodes.map((n) => [n.id, (n as unknown as { title?: string }).title ?? n.id.slice(0, 8)]));
  const critical = new Set(data.critical_path);
  // the table reads like the picture: left to right (prerequisites first), then by title
  const ordered = [...data.nodes].sort((a, b) => (depth.get(a.id) ?? 0) - (depth.get(b.id) ?? 0)
    || String(title.get(a.id)).localeCompare(String(title.get(b.id)), 'zh-Hant'));
  return (
    <section>
      <Crumb projectId={projectId} go={go} trail={[{ label: '依賴圖' }]} tab="graph" />
      <h2>依賴圖</h2>
      <p className="muted small" data-testid="critical-path" data-task-ids={data.critical_path.join(',')}>
        關鍵路徑：{data.critical_path.length ? data.critical_path.map((id) => title.get(id)).join(' → ') : '（無未完成的鏈）'}
      </p>
      <div className="card graph-wrap">
        <svg width={width} height={height} role="img" aria-label="任務依賴圖">
          <defs><marker id="arrow" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#98a2b3" /></marker></defs>
          {data.edges.map((e) => {
            const a = pos.get(e.prerequisite_id);
            const b = pos.get(e.task_id);
            if (!a || !b) return null;
            return <line key={`${e.prerequisite_id}-${e.task_id}`} data-testid="graph-edge" data-from={e.prerequisite_id} data-to={e.task_id}
              x1={a.x + W} y1={a.y + H / 2} x2={b.x} y2={b.y + H / 2} stroke="#98a2b3" strokeWidth={1.5} markerEnd="url(#arrow)" />;
          })}
          {data.nodes.map((n) => {
            const p = pos.get(n.id)!;
            return (
              <g key={n.id} data-testid="graph-node" data-task-id={n.id} data-state={n.state} data-blocked-by={n.blocked_by.join(',')}
                transform={`translate(${p.x},${p.y})`} className={`gnode st-${n.state} ${critical.has(n.id) ? 'critical' : ''}`}>
                <rect width={W} height={H} rx={8} />
                <text x={10} y={21} className="gt">{String(title.get(n.id)).slice(0, 22)}</text>
                <text x={10} y={41} className="gs">{STATE_LABEL[n.state] ?? n.state}{n.blocked_by.length ? `・等待 ${n.blocked_by.length}` : ''}</text>
              </g>
            );
          })}
        </svg>
      </div>
      <h3>表格檢視</h3>
      <table className="card table" data-testid="graph-table">
        <thead><tr><th>任務</th><th>狀態</th><th>前置任務</th><th>等待中</th></tr></thead>
        <tbody>
          {ordered.map((n) => (
            <tr key={n.id} data-testid="graph-row" data-task-id={n.id}>
              <td><Link to={`/projects/${projectId}/tasks/${n.id}`} go={go}>{title.get(n.id)}</Link></td>
              <td><span className={`pill st-${n.state}`}>{STATE_LABEL[n.state] ?? n.state}</span></td>
              <td>{data.edges.filter((e) => e.task_id === n.id).map((e) => title.get(e.prerequisite_id)).join('、') || '—'}</td>
              <td>{n.blocked_by.map((b) => title.get(b)).join('、') || '—'}</td>
            </tr>
          ))}
          {data.nodes.length === 0 && <tr><td colSpan={4} className="muted">此專案尚無任務</td></tr>}
        </tbody>
      </table>
    </section>
  );
}
