// Engine API client (same origin, cookie session). The UI never talks to the DB or to Planka directly.
export type Task = { id: string; project_id: string; title: string; state: string; version: number; planka_card_id: string | null;
  approval_id: string | null; capability: string; updated_at: string | null; pinned_agent: string | null; wait_reason: string | null;
  not_before: string | null; retry_budget: number; spec_revision_id: string | null; proposal_key: string | null;
  parent_task_id: string | null; card_state: 'ok' | 'deleted'; block_reasons: string[]; merge_approval_id: string | null;
  merge_result: { repo: string; merged: boolean; merged_sha?: string; target_before?: string; tree?: string;
    smoke?: { status: string; checks: { name: string; ok: boolean }[] } } | null;
  candidate_sha?: string | null; target_sha?: string | null; candidate_tree?: string | null; priority: number; requirement_ids: string[];
  open_question_id?: string | null; pinned_agent_unix_user?: string | null };
export type Agent = { id: string; unix_user: string; provider: string; capabilities: string[]; state: string; heartbeat_at: string | null;
  current_attempt_id: string | null };
export type EligibleAgents = { items: (Pick<Agent, 'id' | 'unix_user' | 'state' | 'capabilities'> & { busy: boolean })[];
  pinned_agent: string | null };
export type Question = { id: string; task_id: string; attempt_id: string; agent_id: string; agent_unix_user: string;
  kind: 'single' | 'multi' | 'text'; prompt: string; options: { key: string; label: string }[]; min_select: number; max_select: number;
  requires_owner: boolean; state: 'open' | 'answered' | 'canceled'; spec_change_requested: boolean; spec_change_note?: string | null;
  answer: { selected: string[]; text: string | null } | null; answered_by_username: string | null; asked_at: string;
  answered_at: string | null; version: number; can_answer: boolean };
export type Attention = { id: string; dedup_key: string; severity: string; state: string; message: string; links: Record<string, string>;
  created_at: string | null; occurrences: number; last_seen_at: string | null; resolution: string | null;
  kind?: 'fault' | 'question' | 'pin_wait' };
export type DashProject = { id: string; name: string; role: string; counts: Record<string, number>; progress: number | null;
  progress_numerator: number; progress_denominator: number; blocked: number; needs_attention: number; last_updated: string | null };
export type Dashboard = { projects: DashProject[]; agents: Agent[]; attention: Attention[]; snapshot_version: number };
export type StreamEvent = { event_id: string; seq: number; type: string; project_id: string | null; aggregate_id: string; occurred_at: string | null;
  payload: Record<string, unknown> };
export type Graph = { nodes: (Task & { blocked_by: string[] })[]; edges: { task_id: string; prerequisite_id: string }[]; critical_path: string[] };
export type ProposalTask = { key: string; title: string; capability: string; priority: number; requirement_ids: string[]; depends_on: string[];
  parent?: string };
export type Proposal = { tasks: ProposalTask[] };
export type AttachmentMeta = { id: string; filename: string; content_type: string; sensitivity: 'normal' | 'secret' };
export type Spec = { id: string; project_id: string; title: string; created_at: string | null; role?: string | null };
export type SpecMessage = { id: string; seq: number; author_kind: 'user' | 'agent'; author: string; body_markdown: string; attachment_ids: string[];
  attachments: AttachmentMeta[]; proposal: Proposal | null; created_at: string | null };
export type SpecRevision = { id: string; spec_id: string; revision: number; author_kind?: string | null; author_agent_id?: string | null; content_markdown: string; attachment_ids: string[]; proposal: Proposal;
  proposal_digest: string; content_digest: string; status: 'draft' | 'approved' | 'superseded'; approval_id: string | null; version: number;
  created_at: string | null; materialized_task_ids?: string[] };
export type Approval = { id: string; subject: string; digest: string; decision: string; version: number };
export type Attempt = { id: string; seq: number; stage_kind: string; agent_id: string | null; lease_epoch: number | null;
  state: 'queued' | 'leased' | 'running' | 'succeeded' | 'failed' | 'canceled' | 'recovery_pending' | 'needs_input';
  lease_active: boolean; exit_code: number | null; failure_class: string | null; started_at: string | null; finished_at: string | null };
export type TestRun = { run_id: string; status: string; commit_sha: string; candidate_sha: string | null; case_ids: string[]; stage?: string;
  imported_at?: string | null };
export type Project = { id: string; name: string; counts: Record<string, number>; last_updated: string };
export type Sync = { state: 'live' | 'stale' | 'offline'; last_reconciled_at: string | null; lag_seconds: number | null };

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details?: Record<string, unknown>) { super(message); }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, { credentials: 'same-origin', ...init,
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) } });
  } catch {
    throw new ApiError(0, 'offline', 'Engine 無法連線');
  }
  const text = await res.text();
  let body;
  try {
    body = !text && (res.status === 204 || res.status === 205) ? null : JSON.parse(text);
  } catch {
    throw new ApiError(res.status, 'invalid_json', '伺服器回應格式錯誤');
  }
  if (!res.ok) throw new ApiError(res.status, body?.code ?? 'internal', body?.message ?? `HTTP ${res.status}`, body?.details);
  return body as T;
}

/** Pass the original key when retrying the same submission. */
export function post<T>(path: string, body: unknown, key = `web-${crypto.randomUUID()}`): Promise<T> {
  return api<T>(path, { method: 'POST', body: JSON.stringify(body), headers: { 'Idempotency-Key': key } });
}

export function put<T>(path: string, body: unknown): Promise<T> {
  return api<T>(path, { method: 'PUT', body: JSON.stringify(body), headers: { 'Idempotency-Key': `web-${crypto.randomUUID()}` } });
}

export function patch<T>(path: string, body: unknown): Promise<T> {
  return api<T>(path, { method: 'PATCH', body: JSON.stringify(body) });
}

/** Raw-body upload (ADR-0012 §8): the server decides the type from the bytes; the name is display-only. */
export async function uploadFile<T>(projectId: string, file: File): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/v1/projects/${projectId}/attachments`, { method: 'POST', credentials: 'same-origin', body: file,
      headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name),
        'Idempotency-Key': `web-${crypto.randomUUID()}` } });
  } catch {
    throw new ApiError(0, 'offline', `${file.name}：上傳失敗（Engine 無法連線）`);
  }
  const text = await res.text();
  let body: { code?: string; message?: string } | null = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  if (!res.ok) throw new ApiError(res.status, body?.code ?? 'internal', body?.message ?? `${file.name}: HTTP ${res.status}`);
  return body as T;
}
