// Test & Evidence Center (S5, ADR-0016; SPEC §3.5). Read-only on results: there is no control that changes a result or a
// case's mandatory flag. Reruns pick only registered case ids, a commit that already has a run, and an approved env.
import { useState } from 'react';
import { api, ApiError, post, type TestRun } from './api';
import { Banner, Denied, fmt, Link, usePoll } from './common';

type Last = { status: string; run_id: string; commit_sha: string; candidate_sha: string | null; finished_at: string | null } | null;
export type CatalogItem = { case_id: string; requirement_id: string; stage: string; title: string; mode: string | null; required: boolean;
  status: 'REGISTERED' | 'PLANNED' | 'RETIRED'; path: string | null; revision: number; flaky: 'FLAKY' | 'CLEARED' | null; blocking: boolean; last: Last };
type Catalog = { items: CatalogItem[]; coverage: Record<string, string>; uncovered_requirements: string[]; catalog_revision: number | null;
  registry_revision: number | null };
type CaseRun = { run_id: string; status: string; attempt: number; commit_sha: string; candidate_sha: string | null; env_digest: string | null;
  stage: string; finished_at: string | null };
type CaseHistory = { case: CatalogItem; runs: CaseRun[]; flaky: string | null; blocking: boolean };
export type EvidenceItem = { id: string; artifact_id: string; case_id: string | null; type: string; relpath: string; sha256: string; bytes: number;
  state: 'stored' | 'expired'; retention_until: string | null; legal_hold: boolean };
type EvidenceItems = { items: EvidenceItem[]; evidence_incomplete: Record<string, string[]>; problems: Record<string, string>;
  status: 'COMPLETE' | 'EVIDENCE_INCOMPLETE' };
const PROBLEM_LABEL: Record<string, string> = { missing: '檔案不存在', hash_mismatch: '內容與簽章紀錄不符', not_regular: '不是一般檔案',
  outside_run: '路徑超出 run' };

const STAGES = ['S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7'];
const RESULTS = ['PASS', 'FAIL', 'BLOCKED', 'SKIPPED', 'FLAKY', 'INFRA_ERROR', 'NOT_RUN', 'EVIDENCE_INCOMPLETE'];
const COVERAGE_LABEL: Record<string, string> = { covered: '已通過', failing: '最近一次失敗', untested: '尚未執行', planned: '尚未建立測試' };
const CASE_STATUS: Record<string, string> = { REGISTERED: '已登錄', DEPRECATED: '已停用' };
const content = (id: string) => `/api/v1/evidence/${id}/content`;

export function TestCenter({ go }: { go: (p: string) => void }) {
  const [f, setF] = useState({ stage: '', requirement: '', status: '', commit: '' });
  const q = new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString();
  const { data, error } = usePoll(() => api<Catalog>(`/test-catalog${q ? `?${q}` : ''}`), 15000, [q]);
  if (error && !data) return <Denied error={error} />;
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF((p) => ({ ...p, [k]: e.target.value }));
  return (
    <section data-testid="test-center">
      <h2>測試中心</h2>
      <p className="muted small">catalog revision {data?.catalog_revision ?? '—'}・registry revision {data?.registry_revision ?? '—'}</p>
      <div className="filters card">
        <label>階段 <select data-testid="filter-stage" value={f.stage} onChange={set('stage')}>
          <option value="">全部</option>{STAGES.map((s) => <option key={s} value={s}>{s}</option>)}</select></label>
        <label>需求 <input data-testid="filter-requirement" value={f.requirement} onChange={set('requirement')} placeholder="FR-P3-004" /></label>
        <label>結果 <select data-testid="filter-status" value={f.status} onChange={set('status')}>
          <option value="">全部</option><option value="PLANNED">尚未建立測試</option>
          {RESULTS.map((s) => <option key={s} value={s}>{s}</option>)}</select></label>
        <label>Commit <input data-testid="filter-commit" value={f.commit} onChange={set('commit')} placeholder="SHA 開頭" /></label>
      </div>
      {!data ? <p className="muted">載入中…</p> : (
        <>
          <table className="card table" data-testid="case-table">
            <thead><tr><th>案例</th><th>需求</th><th>階段</th><th>必要</th><th>狀態</th><th>最近結果</th><th>Commit</th></tr></thead>
            <tbody>
              {data.items.map((c) => (
                <tr key={c.case_id} data-testid="case-row" data-case-id={c.case_id} data-catalog-status={c.status}
                  data-last-status={c.last?.status ?? ''} data-flaky={c.flaky ?? ''}>
                  <td><Link to={`/tests/cases/${c.case_id}`} go={go}>{c.case_id}</Link> <span className="muted small">{c.title}</span></td>
                  <td><code>{c.requirement_id}</code></td>
                  <td>{c.stage}</td>
                  <td>{c.required ? '必要' : '選用'}</td>
                  <td>{c.status === 'PLANNED' ? <span className="pill">尚未建立測試</span> : CASE_STATUS[c.status] ?? c.status}</td>
                  <td>{c.last ? <span className={`pill run-${c.last.status}`}>{c.last.status}</span> : <span className="muted">尚未執行</span>}
                    {c.flaky === 'FLAKY' && <span className="pill run-FLAKY" data-testid="flaky-badge">FLAKY・阻擋中</span>}</td>
                  <td>{c.last ? <code title={c.last.commit_sha}>{c.last.commit_sha.slice(0, 12)}</code> : '—'}</td>
                </tr>))}
            </tbody>
          </table>
          <h3>未覆蓋的需求（{data.uncovered_requirements.length}）</h3>
          <ul className="uncovered" data-testid="uncovered-requirements">
            {data.uncovered_requirements.map((r) => (
              <li key={r} data-testid="uncovered" data-requirement={r} data-coverage={data.coverage[r]}>
                <code>{r}</code> <span className="muted">{COVERAGE_LABEL[data.coverage[r]] ?? data.coverage[r]}</span></li>))}
          </ul>
        </>)}
    </section>
  );
}

export function CasePage({ caseId, go }: { caseId: string; go: (p: string) => void }) {
  const { data, error, reload } = usePoll(() => api<CaseHistory>(`/test-catalog/${encodeURIComponent(caseId)}`), 10000, [caseId]);
  const [commit, setCommit] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  if (error && !data) return <Denied error={error} />;
  if (!data) return <p className="muted">載入中…</p>;
  const commits = [...new Set(data.runs.map((r) => r.commit_sha))].reverse();
  const rerun = async () => {
    setMsg(null);
    try {
      const r = await post<TestRun>('/test-runs', { case_ids: [caseId], commit_sha: commit || commits[0], env: 'fake' });
      setMsg({ ok: true, text: `已排入重跑，新的 run：${r.run_id}（${r.status}）；原有紀錄保留。` });
      reload();
    } catch (e) {
      setMsg({ ok: false, text: `無法重跑：${(e as ApiError).message}` });
    }
  };
  return (
    <section data-testid="case-page" data-case-id={caseId} data-flaky={data.flaky ?? ''}>
      <h2>{data.case.case_id} <span className="muted">{data.case.title}</span></h2>
      <p className="small">需求 <code>{data.case.requirement_id}</code>・階段 {data.case.stage}・{data.case.required ? '必要案例' : '選用案例'}・
        測試程式 <code>{data.case.path ?? '尚未建立（PLANNED）'}</code>・revision {data.case.revision}</p>
      {data.flaky === 'FLAKY' && <Banner text="FLAKY：同一個 candidate 與環境先失敗後通過。重跑成功不算通過；修正後需在新的 candidate 連續 3 次乾淨通過才解除。" />}
      <h3>完整歷史（{data.runs.length}）</h3>
      <table className="card table" data-testid="case-history">
        <thead><tr><th>時間</th><th>結果</th><th>Run</th><th>Commit</th><th>Candidate</th><th>階段</th></tr></thead>
        <tbody>
          {data.runs.map((r) => (
            <tr key={r.run_id} data-testid="case-run" data-run-id={r.run_id} data-status={r.status} data-commit-sha={r.commit_sha}>
              <td>{fmt(r.finished_at)}</td>
              <td><span className={`pill run-${r.status}`}>{r.status}</span></td>
              <td><Link to={`/test-runs/${r.run_id}`} go={go}><code>{r.run_id.slice(0, 8)}</code></Link></td>
              <td><code title={r.commit_sha}>{r.commit_sha.slice(0, 12)}</code></td>
              <td><code>{r.candidate_sha ? r.candidate_sha.slice(0, 12) : '—'}</code></td>
              <td>{r.stage}</td>
            </tr>))}
        </tbody>
      </table>
      {data.case.status === 'REGISTERED' && commits.length > 0 && (
        <div className="card pad rerun" data-testid="rerun">
          <h3 className="first">重跑已登錄的測試</h3>
          <p className="muted small">只能選擇這個案例、已有執行紀錄的 commit 與核准的環境；不能輸入指令。</p>
          <label>Commit <select data-testid="rerun-commit" value={commit || commits[0]} onChange={(e) => setCommit(e.target.value)}>
            {commits.map((c) => <option key={c} value={c}>{c.slice(0, 12)}</option>)}</select></label>
          <label>環境 <select data-testid="rerun-env" value="fake" disabled><option value="fake">fake（隔離測試環境）</option></select></label>
          <button data-testid="rerun-submit" onClick={rerun}>重跑</button>
          {msg && <p className={msg.ok ? 'ok' : 'error'} data-testid="rerun-result" role="status">{msg.text}</p>}
        </div>)}
    </section>
  );
}

const MEDIA = new Set(['final_screenshot', 'checkpoint_screenshot']);

export function RunEvidence({ runId }: { runId: string }) {
  const { data, error } = usePoll(() => api<EvidenceItems>(`/test-runs/${runId}/evidence-items`), 0, [runId]);
  if (error && !data) return <Denied error={error} />;
  if (!data) return <p className="muted">載入證據中…</p>;
  const byCase = new Map<string, EvidenceItem[]>();
  for (const e of data.items) byCase.set(e.case_id ?? '（整次執行）', [...(byCase.get(e.case_id ?? '（整次執行）') ?? []), e]);
  return (
    <section data-testid="run-evidence" data-status={data.status}>
      <h3>證據 <span className={`pill ${data.status === 'COMPLETE' ? 'run-PASS' : 'run-EVIDENCE_INCOMPLETE'}`}>{data.status}</span></h3>
      {data.status === 'EVIDENCE_INCOMPLETE' && (
        <div className="banner error" role="alert" data-testid="evidence-incomplete">缺少必需證據，不能作為驗收：
          {Object.entries(data.evidence_incomplete).map(([c, t]) => <span key={c} data-testid="missing-case" data-case-id={c}
            data-missing={t.join(',')}> {c}（{t.join('、')}）</span>)}
          {Object.entries(data.problems ?? {}).map(([id, why]) => <span key={id} data-testid="evidence-problem" data-artifact-id={id}
            data-problem={why}> {id}：{PROBLEM_LABEL[why] ?? why}</span>)}</div>)}
      {[...byCase.entries()].map(([cid, items]) => (
        <div key={cid} className="card evidence-case" data-testid="evidence-case" data-case-id={cid}>
          <h4>{cid}</h4>
          {items.filter((e) => e.type === 'video' && e.state === 'stored').map((e) => (
            <figure key={e.id}><video controls preload="metadata" src={content(e.id)} data-testid="evidence-video" data-evidence-id={e.id}
              data-sha256={e.sha256} width={640} /><figcaption className="small muted">影片・sha256 <code>{e.sha256.slice(0, 16)}</code></figcaption></figure>))}
          <div className="shots">
            {items.filter((e) => MEDIA.has(e.type) && e.state === 'stored').map((e) => (
              <a key={e.id} href={content(e.id)} target="_blank" rel="noopener noreferrer">
                <img src={content(e.id)} alt={e.relpath.split('/').pop()} data-testid="evidence-screenshot" data-evidence-id={e.id} width={160} /></a>))}
          </div>
          <ul className="small">
            {items.filter((e) => e.type !== 'video' && !MEDIA.has(e.type)).map((e) => (
              <li key={e.id} data-testid="evidence-file" data-type={e.type} data-state={e.state}>
                {e.state === 'stored'
                  ? <a href={content(e.id)} download data-testid="evidence-download" data-evidence-id={e.id}>{e.type}：{e.relpath.split('/').pop()}</a>
                  : <span className="muted">{e.type}：已過保留期移除（紀錄保留）</span>}
                <span className="muted"> {Math.round(e.bytes / 1024)} KiB・sha256 <code>{e.sha256.slice(0, 16)}</code>{e.legal_hold ? '・保留中（hold）' : ''}</span></li>))}
          </ul>
        </div>))}
    </section>
  );
}
