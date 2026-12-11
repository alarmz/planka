// Engine API client (same origin, cookie session). The UI never talks to the DB or to Planka directly.
export type Task = { id: string; project_id: string; title: string; state: string; version: number; planka_card_id: string | null;
  approval_id: string | null; capability: string; updated_at: string | null };
export type Attempt = { id: string; seq: number; stage_kind: string; agent_id: string | null; lease_epoch: number | null; state: string;
  lease_active: boolean; exit_code: number | null; failure_class: string | null; started_at: string | null; finished_at: string | null };
export type TestRun = { run_id: string; status: string; commit_sha: string; candidate_sha: string | null; case_ids: string[]; stage?: string;
  imported_at?: string | null };
export type Project = { id: string; name: string; counts: Record<string, number>; last_updated: string };
export type Sync = { state: 'live' | 'stale' | 'offline'; last_reconciled_at: string | null; lag_seconds: number | null };

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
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
  const body = text ? JSON.parse(text) : null;
  if (!res.ok) throw new ApiError(res.status, body?.code ?? 'internal', body?.message ?? `HTTP ${res.status}`);
  return body as T;
}
