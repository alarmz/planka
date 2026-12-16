// Shared UI pieces: labels, polling hook, links, error banner. Visible text is zh-TW; data-* attributes carry raw enums.
import { Fragment, useCallback, useEffect, useState, type ReactNode } from 'react';
import { api, ApiError, type Project } from './api';

export const STATE_LABEL: Record<string, string> = {
  DRAFT: '草稿', WAIT_APPROVAL: '待核准', BLOCKED: '受阻', READY: '可派工', LEASED: '已指派', RUNNING: '執行中',
  REVIEW_QUEUED: '等待審查', REVIEWING: '審查中', VALIDATION_QUEUED: '等待驗證', VALIDATING: '驗證中', MERGE_PENDING: '等待合併',
  DONE: '完成', HOLD: '暫停', CANCEL_REQUESTED: '取消中', CANCELED: '已取消', RECOVERY_PENDING: '復原中', NEEDS_ATTENTION: '需處理',
  FAILED: '失敗',
};
export const STATES = Object.keys(STATE_LABEL);
export const AGENT_LABEL: Record<string, string> = {
  idle: '閒置', online: '在線', busy: '工作中', draining: '排空中', disabled: '已停用', offline: '離線', auth_required: '需重新認證',
  quarantined: '已隔離',
};

export const fmt = (ts: string | null | undefined) => (ts ? new Date(ts).toLocaleString('zh-TW', { hour12: false }) : '—');

export function usePoll<T>(fn: () => Promise<T>, ms: number, deps: unknown[]): { data?: T; error?: ApiError; reload: () => void } {
  const [state, setState] = useState<{ data?: T; error?: ApiError }>({});
  const [n, setN] = useState(0);
  const reload = useCallback(() => setN((x) => x + 1), []);
  useEffect(() => {
    let alive = true;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const data = await fn();
        if (alive) setState({ data });
      } catch (e) {
        if (alive) setState((s) => ({ data: (e as ApiError).status === 0 ? s.data : undefined, error: e as ApiError }));
        if ((e as ApiError).status === 401) { window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname)}`); return; }
        if ((e as ApiError).status === 403 || (e as ApiError).status === 404) return; // denial is final: stop polling
      }
      if (alive && ms > 0) timer = window.setTimeout(tick, ms);
    };
    void tick();
    return () => { alive = false; window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, n]);
  return { ...state, reload };
}

export function Link({ to, go, children, testid }: { to: string; go: (p: string) => void; children: ReactNode; testid?: string }) {
  return <a href={to} data-testid={testid} onClick={(e) => { e.preventDefault(); go(to); }}>{children}</a>;
}

export function Banner({ text }: { text: string }) {
  return <div className="banner error" role="alert" data-testid="error-banner">{text}</div>;
}

export function Denied({ error }: { error: ApiError }) {
  const msg = error.status === 404 || error.status === 403 ? '找不到此資源，或你沒有此專案的權限。'
    : error.status === 0 ? 'Engine 目前無法連線，顯示的資料可能已過期。' : `載入失敗（${error.code}）`;
  return <Banner text={msg} />;
}

export const canWrite = (role: string | null | undefined) => role === 'operator' || role === 'owner';

/** 專案 › <project name> › …trail: every project sub-page says which project it belongs to and links back. */
export function Crumb({ projectId, go, trail = [] }: { projectId: string; go: (p: string) => void; trail?: { label: ReactNode; to?: string }[] }) {
  const projects = usePoll(() => api<{ items: Project[] }>('/projects'), 0, []);
  const name = projects.data?.items.find((p) => p.id === projectId)?.name ?? '…';
  return (
    <nav className="crumb muted small" data-testid="crumb" data-project-id={projectId}>
      <Link to="/projects" go={go}>專案</Link><span className="sep">›</span><strong className="crumb-project">{name}</strong>
      {trail.map((t, i) => <Fragment key={i}><span className="sep">›</span>{t.to ? <Link to={t.to} go={go}>{t.label}</Link> : <span>{t.label}</span>}</Fragment>)}
    </nav>
  );
}
