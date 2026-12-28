// Specification Studio (SPEC §3.4, ADR-0012 §2, §3, §8): discussion with the discussion agent (fake profile: fixture
// agent), images, immutable revisions, owner approval bound to the digest, atomic materialization into a task DAG.
import { ArchiveButton } from './p2-notion';
import { AiDraftButton, SpecAuthorLabel } from './p2-proposals';
import { useRef, useState, type FormEvent } from 'react';
import { api, ApiError, post, uploadFile, type AttachmentMeta, type Dashboard, type Spec, type SpecMessage, type SpecRevision } from './api';
import { Banner, canWrite, Crumb, Denied, fmt, Link, usePoll } from './common';
import { Markdown } from './markdown';

const REV_LABEL: Record<string, string> = { draft: '草稿', approved: '已核准', superseded: '已被取代' };

function explain(e: ApiError): string {
  if (e.status === 0) return '回應遺失：無法確認伺服器是否已處理，請再按一次（重送是安全的，不會重複建立）。';
  switch (e.code) {
    case 'revision_not_approved': return '此規格版本尚未核准，不能建立任務。請先由 owner 核准。';
    case 'not_latest': return '只能核准最新的規格版本。';
    case 'digest_mismatch': return '內容摘要不符：規格已變更，請重新載入後再核准。';
    case 'self_approval': return '作者不能核准自己的版本（四眼原則）。';
    case 'secret_detected': return `附件含疑似秘密（secret），不能送給模型：${e.message}`;
    case 'invalid_proposal': {
      const errs = (e.details?.errors as { key: string; reason: string }[] | undefined) ?? [];
      return `任務提案無效，未建立任何任務：${errs.map((x) => `${x.key} ${x.reason}`).join('；') || e.message}`;
    }
    default: return `${e.message}（${e.code}）`;
  }
}

export function SpecsPage({ projectId, go }: { projectId: string; go: (p: string) => void }) {
  const list = usePoll(() => api<{ items: Spec[] }>(`/projects/${projectId}/specs`), 0, [projectId]);
  const roleQ = usePoll(() => api<Dashboard>(`/dashboard?project_id=${projectId}`), 0, [projectId]);
  const role = roleQ.data?.projects.find((p) => p.id === projectId)?.role ?? null;
  const [title, setTitle] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const create = async (e: FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      const s = await post<Spec>(`/projects/${projectId}/specs`, { title });
      go(`/specs/${s.id}`);
    } catch (ex) { setErr(explain(ex as ApiError)); }
  };
  if (list.error && !list.data) return <Denied error={list.error} />;
  return (
    <section>
      <Crumb projectId={projectId} go={go} trail={[{ label: '規格' }]} tab="specs" />
      <h2>規格</h2>
      <AiDraftButton projectId={projectId} role={role} go={go} />
      {err && <Banner text={err} />}
      <form className="card controls pad" onSubmit={create}>
        <input data-testid="spec-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="新規格標題" required maxLength={200} />
        <button data-testid="spec-new" type="submit" disabled={!title.trim()}>建立規格</button>
      </form>
      <ul className="list">
        {(list.data?.items ?? []).map((s) => (
          <li key={s.id} className="card pad" data-testid="spec-row"><Link to={`/specs/${s.id}`} go={go}>{s.title}</Link>
            <span className="muted small">　{fmt(s.created_at)}</span></li>
        ))}
        {list.data && list.data.items.length === 0 && <li className="muted">尚無規格</li>}
      </ul>
    </section>
  );
}

function AttachmentView({ a }: { a: AttachmentMeta }) {
  const url = `/api/v1/attachments/${a.id}/content`;
  if (a.content_type.startsWith('image/')) return <a href={url} target="_blank" rel="noopener noreferrer"><img className="att-img" src={url} alt={a.filename} /></a>;
  return <a className="chip" href={url} data-sensitivity={a.sensitivity}>{a.filename}</a>;
}

export function SpecStudio({ specId, go }: { specId: string; go: (p: string) => void }) {
  const spec = usePoll(() => api<Spec>(`/specs/${specId}`), 0, [specId]);
  const msgs = usePoll(() => api<{ items: SpecMessage[] }>(`/specs/${specId}/messages`), 0, [specId]);
  const revs = usePoll(() => api<{ items: SpecRevision[] }>(`/specs/${specId}/revisions`), 0, [specId]);
  const [input, setInput] = useState('');
  const [staged, setStaged] = useState<(AttachmentMeta & { project_id?: string })[]>([]);
  const [draft, setDraft] = useState<string | null>(null);
  const [proposal, setProposal] = useState('');
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<string[] | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const inFlight = useRef(false);
  if (spec.error && !spec.data) return <Denied error={spec.error} />;
  const s = spec.data;
  if (!s) return <p className="muted">載入中…</p>;
  const write = canWrite(s.role);
  const items = msgs.data?.items ?? [];
  const revisions = revs.data?.items ?? [];
  const latest = revisions.length ? revisions[revisions.length - 1] : null;
  const approved = [...revisions].reverse().find((r) => r.status === 'approved') ?? null;
  const target = approved ?? latest; // what "建立任務" works on: the approved revision, else (to explain why not) the latest
  const lastProposal = [...items].reverse().find((m) => m.author_kind === 'agent' && m.proposal);
  const run = async (what: string, fn: () => Promise<void>) => {
    if (inFlight.current) return; // one request at a time: a double click sends nothing extra
    inFlight.current = true;
    setBusy(what);
    setErr(null);
    try { await fn(); } catch (e) { setErr(explain(e as ApiError)); } finally { inFlight.current = false; setBusy(null); }
  };
  const attach = async (files: FileList | null) => {
    if (!files) return;
    for (const f of Array.from(files)) {
      try {
        const a = await uploadFile<AttachmentMeta>(s.project_id, f);
        setStaged((x) => [...x, a]);
        setErr(null);
      } catch (e) { setErr(`${(e as ApiError).message}`); }
    }
    if (fileRef.current) fileRef.current.value = '';
  };
  const send = () => run('send', async () => {
    try {
      await post(`/specs/${specId}/messages`, { body_markdown: input, attachment_ids: staged.map((a) => a.id) });
    } catch (e) {
      if ((e as ApiError).code === 'secret_detected') setStaged((x) => x.filter((a) => a.sensitivity !== 'secret'));
      throw e;
    }
    setInput('');
    setStaged([]);
    msgs.reload();
  });
  const save = () => run('save', async () => {
    const p = proposal.trim() ? JSON.parse(proposal) : { tasks: [] };
    const atts = items.flatMap((m) => m.attachments).filter((a) => a.sensitivity !== 'secret').map((a) => a.id);
    await post(`/specs/${specId}/revisions`, { content_markdown: draft ?? latest?.content_markdown ?? '', proposal: p,
      attachment_ids: [...new Set(atts)] });
    revs.reload();
  });
  const approve = () => run('approve', async () => {
    if (!latest) return;
    const cur = await api<SpecRevision>(`/spec-revisions/${latest.id}`);
    await post(`/spec-revisions/${latest.id}/approve`, { decision: 'approve', digest: cur.content_digest, expected_version: cur.version,
      ...(reason ? { reason } : {}) });
    revs.reload();
  });
  const materialize = () => run('materialize', async () => {
    if (!target) throw new ApiError(409, 'revision_not_approved', 'no revision');
    const cur = await api<SpecRevision>(`/spec-revisions/${target.id}`);
    const r = await post<{ items: { id: string }[]; replayed: boolean }>(`/spec-revisions/${target.id}/materialize`,
      { proposal_digest: cur.proposal_digest, expected_version: cur.version });
    setResult(r.items.map((t) => t.id));
    revs.reload();
  });
  return (
    <section>
      <Crumb projectId={s.project_id} go={go} trail={[{ label: '規格', to: `/projects/${s.project_id}/specs` }, { label: s.title }]} />
      <h2>{s.title}</h2>
      <AiDraftButton projectId={s.project_id} specId={s.id} role={s.role} go={go} />
      {err && <Banner text={err} />}
      <div className="studio">
        <div className="card pad">
          <h3 className="first">討論</h3>
          <ol className="msgs">
            {items.map((m) => (
              <li key={m.id} data-testid="msg-row" data-author-kind={m.author_kind} className={`msg msg-${m.author_kind}`}>
                <div className="muted small">{m.author_kind === 'agent' ? '討論 agent' : m.author}・{fmt(m.created_at)}</div>
                <Markdown text={m.body_markdown} />
                {m.attachments.length > 0 && <div className="atts">{m.attachments.map((a) => <AttachmentView key={a.id} a={a} />)}</div>}
                {m.proposal && <div className="muted small">附任務提案：{m.proposal.tasks.length} 項
                  {write && m === lastProposal && <> <button data-testid="proposal-adopt" className="link"
                    onClick={() => setProposal(JSON.stringify(m.proposal, null, 2))}>採用此提案</button></>}</div>}
              </li>
            ))}
            {items.length === 0 && <li className="muted">尚無討論</li>}
          </ol>
          {write && (
            <div className="composer">
              <textarea data-testid="msg-input" value={input} onChange={(e) => setInput(e.target.value)} rows={3} placeholder="以 Markdown 描述需求…" />
              <div className="controls">
                <input ref={fileRef} data-testid="msg-attach" type="file" onChange={(e) => { void attach(e.target.files); }} />
                {staged.map((a) => (
                  <span key={a.id} className={`chip ${a.sensitivity === 'secret' ? 'secret' : ''}`} data-testid="attachment-chip"
                    data-attachment-id={a.id} data-sensitivity={a.sensitivity}>{a.filename}{a.sensitivity === 'secret' ? '（含秘密，不會送出）' : ''}</span>
                ))}
                <button data-testid="msg-send" disabled={!input.trim() || busy === 'send'} onClick={send}>送出</button>
              </div>
            </div>
          )}
        </div>
        <div className="card pad">
          <h3 className="first">規格草稿</h3>
          {write && <>
            <textarea data-testid="draft-editor" rows={8} value={draft ?? latest?.content_markdown ?? ''} onChange={(e) => setDraft(e.target.value)} />
            <label>任務提案（JSON）<textarea data-testid="proposal-editor" rows={6} value={proposal} onChange={(e) => setProposal(e.target.value)}
              placeholder='{"tasks": []}' /></label>
            <div className="controls"><button data-testid="draft-save" disabled={busy === 'save'} onClick={save}>儲存為新版本</button></div>
          </>}
          <h3>版本</h3>
          <table className="table">
            <thead><tr><th>#</th><th>狀態</th><th>摘要</th><th>時間</th></tr></thead>
            <tbody>
              {revisions.map((r) => (
                <tr key={r.id} data-testid="revision-row" data-revision={r.revision} data-status={r.status} data-digest={r.content_digest}>
                  <td>{r.revision}<SpecAuthorLabel authorKind={r.author_kind} authorAgentId={r.author_agent_id} />
                    {r.status !== 'draft' && <ArchiveButton projectId={s.project_id} kind="spec" docId={r.id} role={s.role} />}</td>
                  <td><span className={`pill rev-${r.status}`}>{REV_LABEL[r.status]}</span></td>
                  <td><code title={r.content_digest}>{r.content_digest.slice(0, 12)}</code></td><td>{fmt(r.created_at)}</td>
                </tr>
              ))}
              {revisions.length === 0 && <tr><td colSpan={4} className="muted">尚無版本</td></tr>}
            </tbody>
          </table>
          {s.role === 'owner' && latest && latest.status === 'draft' && (
            <div className="controls">
              <input data-testid="approve-reason" className="grow" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="核准理由" />
              <button data-testid="approve-btn" disabled={busy === 'approve'} onClick={approve}>核准第 {latest.revision} 版</button>
            </div>
          )}
          {write && (
            <div className="controls">
              <button data-testid="materialize-btn" disabled={busy === 'materialize'} onClick={materialize}>依核准版本建立任務</button>
              {result && <span data-testid="materialize-result" data-task-ids={result.join(',')}>已建立 {result.length} 個任務（暫停中，需放行）</span>}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
