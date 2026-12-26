// Shared UI pieces: labels, polling hook, links, error banner. Visible text is zh-TW; data-* attributes carry raw enums.
import { createContext, useContext, Fragment, useCallback, useEffect, useState, type ReactNode } from 'react';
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

// Pages already handle initial failures. Keep a shared warning while showing stale data.
const PollWarning = createContext<((error: ApiError) => () => void) | null>(null);

export function PollWarnings({ children }: { children: ReactNode }) {
  const [errors, setErrors] = useState<ApiError[]>([]);
  const report = useCallback((error: ApiError) => {
    setErrors((prev) => [...prev, error]);
    return () => setErrors((prev) => prev.filter((item) => item !== error));
  }, []);
  return (
    <PollWarning.Provider value={report}>
      {errors.length > 0 && <Denied error={errors[0]} />}
      {children}
    </PollWarning.Provider>
  );
}

export function usePoll<T>(fn: () => Promise<T>, ms: number, deps: unknown[]): { data?: T; error?: ApiError; reload: () => void } {
  const [state, setState] = useState<{ data?: T; error?: ApiError }>({});
  const report = useContext(PollWarning);
  const warning = state.data !== undefined ? state.error : undefined;
  useEffect(() => {
    if (warning && report) return report(warning);
  }, [warning, report]);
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
        if (!alive) return;
        const error = e as ApiError;
        const clear = [401, 403, 404].includes(error.status);
        setState((s) => ({ data: clear ? undefined : s.data, error }));
        if (error.status === 401) { window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname)}`); return; }
        if (clear) return; // denial is final: stop polling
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
export const PROJECT_TABS: { key: string; label: string; path: string }[] = [
  { key: 'graph', label: '依賴圖', path: 'graph' }, { key: 'specs', label: '規格', path: 'specs' },
  { key: 'milestones', label: '里程碑', path: 'milestones' }, { key: 'guidance', label: 'Agent 指引', path: 'guidance' },
  { key: 'repository', label: 'Repository', path: 'repository' },
];

/** `tab`: the page is one of the project's own pages, so the project tab row is shown under the breadcrumb (ADR-0028 §3). */
export function Crumb({ projectId, go, trail = [], tab }: { projectId: string; go: (p: string) => void; trail?: { label: ReactNode; to?: string }[];
  tab?: string }) {
  const projects = usePoll(() => api<{ items: Project[] }>('/projects'), 0, []);
  const name = projects.data?.items.find((p) => p.id === projectId)?.name ?? '…';
  return (
    <>
      <nav className="crumb muted small" data-testid="crumb" data-project-id={projectId}>
        <Link to="/projects" go={go}>專案</Link><span className="sep">›</span><strong className="crumb-project">{name}</strong>
        {trail.map((t, i) => <Fragment key={i}><span className="sep">›</span>{t.to ? <Link to={t.to} go={go}>{t.label}</Link> : <span>{t.label}</span>}</Fragment>)}
      </nav>
      {tab && (
        <nav className="tabs" data-testid="project-tabs" aria-label="專案頁面">
          {PROJECT_TABS.map((t) => (
            <a key={t.key} href={`/projects/${projectId}/${t.path}`} className={t.key === tab ? 'tab on' : 'tab'} data-testid={`project-tab-${t.key}`}
              aria-current={t.key === tab ? 'page' : undefined} onClick={(e) => { e.preventDefault(); go(`/projects/${projectId}/${t.path}`); }}>{t.label}</a>
          ))}
        </nav>
      )}
    </>
  );
}
