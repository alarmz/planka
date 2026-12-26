// W3 (ADR-0022 畫面): the parts of web/src/p2-proposals.tsx that need no browser and no Engine. Pure functions are called
// directly; presentational components are rendered to static markup. The numbers W3-1 … W3-7 are the items of
// docs/dev/tickets/p2/W3.md「要做到的」. The full flows are tests/e2e/ui/G7-1*.spec.ts (run by the integrator).
import { expect, test } from '@playwright/test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiError } from '../../web/src/api';
// The root tsconfig has no `jsx` option (TS6142); web/src itself is type-checked by `npx tsc -p web`.
// @ts-ignore TS6142
import { AiDraftButton, AI_APPROVAL_NOTE, answerBody, answerProblem, canAskDraft, canPickTarget, canPropose, confirmText, draftProgress, errorText, personLabel, pollMs, proposalActions, ProposalList, ProposalView, REJECTABLE, reasonText, sourceLabel, SpecAuthorLabel, STATUS_LABEL, statusLabel, submitBody, taskRows, textProblem, TEXT_MAX } from '../../web/src/p2-proposals';

type Me = { id: string; roles: string[]; owns_projects: boolean };
type P = Record<string, unknown>;

const ALICE = '11111111-1111-4111-8111-111111111111'; // proposer
const BOB = '22222222-2222-4222-8222-222222222222'; // designated owner
const CAROL = '33333333-3333-4333-8333-333333333333'; // project_creator, not involved
const DAVE = '44444444-4444-4444-8444-444444444444'; // nobody
const AGENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PROJECT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SPEC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const alice: Me = { id: ALICE, roles: [], owns_projects: true };
const bob: Me = { id: BOB, roles: [], owns_projects: true };
const carol: Me = { id: CAROL, roles: ['project_creator'], owns_projects: false };
const dave: Me = { id: DAVE, roles: [], owns_projects: false };

const prop = (over: P = {}): P => ({ id: PID, status: 'planning', version: 3, idea: '做一個訂便當系統', proposer_id: ALICE, owner_id: BOB,
  origin_agent_id: null, author_agent_id: null, feedback: null, document: null, question: null, answers: [], failures: 0, reason: null,
  project_id: null, spec_id: null, revision_id: null, attachment_ids: [], repo_target_id: null, created_at: '2026-12-26T01:02:03Z', ...over });
const DOC = { name: '訂便當系統', content_markdown: '# 訂便當\n\n每天 **十點** 前收單。', proposal: { tasks: [
  { key: 'api', title: '訂單 API', capability: 'dev', priority: 1, requirement_ids: [], depends_on: [] },
  { key: 'ui', title: '訂單畫面', capability: 'dev', priority: 2, requirement_ids: [], depends_on: ['api'] },
  { key: 'ui-list', title: '清單元件', capability: 'dev', priority: 2, requirement_ids: [], depends_on: ['api', 'ghost'], parent: 'ui' }] } };
const SINGLE = { kind: 'single', prompt: '要支援幾家店？', options: [{ key: '1', label: '一家' }, { key: '2', label: '多家' }] };
const MULTI = { kind: 'multi', prompt: '要哪些付款方式？', min_select: 1, max_select: 2,
  options: [{ key: '1', label: '現金' }, { key: '2', label: '轉帳' }, { key: '3', label: '行動支付' }] };
const TEXT = { kind: 'text', prompt: '預算上限？', options: [] };
const keys = (p: P, me: Me, role?: string | null): string[] => proposalActions(p, me, role).map((a: { key: string }) => a.key);
const noop = () => undefined;
const view = (p: P, me: Me, extra: P = {}) =>
  renderToStaticMarkup(createElement(ProposalView, { p, me, names: {}, busy: null, onAction: noop, go: noop, ...extra }));

// ---------------------------------------------------------------- W3-1 list
test('W3-1 八個狀態都有中文標示；不認得的狀態原樣顯示', () => {
  expect(STATUS_LABEL).toEqual({ pending: '待受理', planning: '規劃中', needs_input: '等待回答', awaiting_owner: '等待 owner 決定',
    created: '已建立', drafted: '草稿完成', failed: '失敗', rejected: '已拒絕' });
  expect(statusLabel('planning')).toBe('規劃中');
  expect(statusLabel('brand_new')).toBe('brand_new');
});

test('W3-1 來源：人提出／agent 提出；人名對照（自己、查得到的、查不到的）', () => {
  expect(sourceLabel(prop())).toBe('人');
  expect(sourceLabel(prop({ origin_agent_id: AGENT, proposer_id: null }))).toBe('agent');
  expect(personLabel(ALICE, alice, {})).toBe('你');
  expect(personLabel(BOB, alice, { [BOB]: 'bob' })).toBe('bob');
  expect(personLabel(BOB, alice, {})).toBe('其他使用者（22222222）');
  expect(personLabel(null, alice, {})).toBe('—');
});

test('W3-1 清單：每列有構想摘要、來源、狀態、owner、時間；長構想只顯示摘要', () => {
  const long = '很長的構想'.repeat(80);
  const html = renderToStaticMarkup(createElement(ProposalList, { me: alice, names: { [BOB]: 'bob' }, go: noop,
    items: [prop(), prop({ id: SPEC, idea: long, status: 'pending', origin_agent_id: AGENT, proposer_id: null, owner_id: ALICE })] }));
  expect(html.match(/data-testid="proposal-row"/g)).toHaveLength(2);
  expect(html).toContain(`href="/proposals/${PID}"`);
  expect(html).toContain('做一個訂便當系統');
  expect(html).toContain('data-state="planning"');
  expect(html).toContain('規劃中');
  expect(html).toContain('待受理');
  expect(html).toContain('bob');
  expect(html).toContain('>agent<');
  expect(html, 'the summary is cut').not.toContain(long);
  expect(html).toContain('…');
});

test('W3-1 空清單說明這一頁是做什麼的', () => {
  const html = renderToStaticMarkup(createElement(ProposalList, { me: alice, names: {}, go: noop, items: [] }));
  expect(html).toContain('data-testid="proposals-empty"');
  expect(html).toContain('目前沒有提案');
  expect(html).toContain('規劃 agent');
  expect(html).toContain('owner');
});

// ---------------------------------------------------------------- W3-2 form
test('W3-2 誰看得到「提出新專案」：project_creator 或任一專案的 owner（照後端 planning.creator）', () => {
  expect(canPropose(carol)).toBe(true);
  expect(canPropose(alice)).toBe(true);
  expect(canPropose(dave)).toBe(false);
  expect(canPropose(undefined)).toBe(false);
});

test('W3-2 repo target 欄只給 repo_admin', () => {
  expect(canPickTarget({ ...alice, roles: ['repo_admin'] })).toBe(true);
  expect(canPickTarget(alice)).toBe(false);
  expect(canPickTarget(carol)).toBe(false);
});

test('W3-2 構想／意見文字檢查：必填、上限 20000 字', () => {
  expect(TEXT_MAX).toBe(20000);
  expect(textProblem('', '構想')).toBe('請輸入構想。');
  expect(textProblem('   \n', '構想')).toBe('請輸入構想。');
  expect(textProblem('x'.repeat(20001), '構想')).toBe('構想最多 20,000 個字，目前 20,001 個字。');
  expect(textProblem('x'.repeat(20000), '構想')).toBeNull();
});

test('W3-2 送出的內容：選填欄位沒填就不送；附件沒勾同意就不送', () => {
  expect(submitBody({ idea: ' 做便當系統 ', ownerId: '', targetId: '', attachmentIds: [], consent: false })).toEqual({ idea: '做便當系統' });
  expect(submitBody({ idea: 'x', ownerId: BOB, targetId: SPEC, attachmentIds: [PID], consent: true }))
    .toEqual({ idea: 'x', owner_id: BOB, repo_target_id: SPEC, attachment_ids: [PID], send_attachments: true });
  expect(submitBody({ idea: 'x', ownerId: BOB, targetId: '', attachmentIds: [PID], consent: false }), 'no consent: nothing leaves')
    .toEqual({ idea: 'x', owner_id: BOB });
});

// ---------------------------------------------------------------- W3-3 detail
test('W3-3 失敗原因有中文對照；不認得的原因帶原始代碼', () => {
  for (const r of ['secret_detected', 'invalid_document', 'invalid_proposal', 'unknown_key', 'cycle', 'duplicate_key', 'self_dependency',
    'capability', 'too_many', 'provider_failed', 'permission_denied', 'workspace_error', 'tree_not_clear', 'draft_refused', 'owner_required',
    'project_access_denied', 'attachment_unavailable', 'proposer_unavailable', 'artifact_tampered', 'unsupported_type', 'cancel']) {
    expect(reasonText(r), r).toMatch(/[一-鿿]/);
    expect(reasonText(r), r).not.toContain(r);
  }
  expect(reasonText('cycle')).toContain('循環');
  expect(reasonText('secret_detected')).toContain('機密');
  expect(reasonText('weird_new')).toBe('規劃失敗（weird_new）');
  expect(reasonText(null)).toBe('');
});

test('W3-3 任務清單：標題與前置關係（前置顯示標題，找不到的顯示 key）', () => {
  expect(taskRows(DOC.proposal)).toEqual([
    { key: 'api', title: '訂單 API', capability: 'dev', needs: [], parent: null },
    { key: 'ui', title: '訂單畫面', capability: 'dev', needs: ['訂單 API'], parent: null },
    { key: 'ui-list', title: '清單元件', capability: 'dev', needs: ['訂單 API', 'ghost'], parent: '訂單畫面' }]);
  expect(taskRows(null)).toEqual([]);
  expect(taskRows({})).toEqual([]);
});

test('W3-3 提案頁：構想、狀態、規格草稿（markdown）、任務清單', () => {
  const html = view(prop({ status: 'awaiting_owner', document: DOC, author_agent_id: AGENT }), bob);
  expect(html).toContain('data-testid="proposal-page"');
  expect(html).toContain('data-state="awaiting_owner"');
  expect(html).toContain('等待 owner 決定');
  expect(html).toContain('做一個訂便當系統');
  expect(html).toContain('訂便當系統');
  expect(html, 'markdown is rendered').toContain('<strong>十點</strong>');
  expect(html.match(/data-testid="proposal-task"/g)).toHaveLength(3);
  expect(html).toContain('訂單 API');
});

test('W3-3 失敗的提案顯示中文原因；規劃中但上一次失敗也說明', () => {
  const failed = view(prop({ status: 'failed', reason: 'cycle', failures: 3 }), alice);
  expect(failed).toContain('data-testid="proposal-reason"');
  expect(failed).toContain(reasonText('cycle'));
  const retry = view(prop({ status: 'planning', reason: 'invalid_proposal', failures: 1 }), alice);
  expect(retry).toContain('data-testid="proposal-retry"');
  expect(retry).toContain('第 1 次');
});

test('W3-3 規劃中自動更新；結束的狀態不再輪詢', () => {
  expect(pollMs('planning')).toBe(3000);
  for (const s of ['pending', 'needs_input', 'awaiting_owner']) expect(pollMs(s), s).toBe(15000);
  for (const s of ['created', 'drafted', 'failed', 'rejected']) expect(pollMs(s), s).toBe(0);
  expect(pollMs(undefined)).toBe(0);
  expect(view(prop(), alice)).toContain('data-testid="proposal-working"');
});

// ---------------------------------------------------------------- W3-4 actions
test('W3-4 待受理 → 「受理」只給 project_creator（或同時是指定 owner 的專案 owner）；提案相關的人可拒絕', () => {
  const p = prop({ status: 'pending', origin_agent_id: AGENT, proposer_id: null, owner_id: BOB });
  expect(keys(p, carol)).toEqual(['accept', 'reject']);
  expect(keys(p, bob), 'designated owner who owns a project passes both backend checks').toEqual(['accept', 'reject']);
  expect(keys(p, { ...bob, owns_projects: false }), 'designated owner without creator rights').toEqual(['reject']);
  expect(keys(p, dave)).toEqual([]);
});

test('W3-4 等待回答 → 提案人或指定 owner 可回答；requires_owner 的題目只有 owner', () => {
  const p = prop({ status: 'needs_input', question: SINGLE });
  expect(keys(p, alice)).toEqual(['answer', 'reject']);
  expect(keys(p, bob)).toEqual(['answer', 'reject']);
  expect(keys(p, carol), 'a creator may reject but not answer').toEqual(['reject']);
  const ownerOnly = prop({ status: 'needs_input', question: { ...SINGLE, requires_owner: true } });
  expect(keys(ownerOnly, alice)).toEqual(['reject']);
  expect(keys(ownerOnly, bob)).toEqual(['answer', 'reject']);
});

test('W3-4 既有專案的草稿提問：看專案角色（owner 可答 requires_owner；viewer 不能答）', () => {
  const p = prop({ status: 'needs_input', project_id: PROJECT, spec_id: SPEC, owner_id: ALICE, question: { ...TEXT, requires_owner: true } });
  expect(keys(p, alice, 'operator'), 'proposer but the question needs the owner').toEqual(['reject']);
  expect(keys(p, bob, 'owner')).toEqual(['answer']);
  expect(keys(p, bob, 'viewer')).toEqual([]);
  expect(keys(prop({ status: 'needs_input', project_id: PROJECT, owner_id: ALICE, question: TEXT }), alice, 'operator')).toEqual(['answer', 'reject']);
  expect(keys(prop({ status: 'needs_input', project_id: PROJECT, owner_id: ALICE, question: TEXT }), alice, null), 'lost project access').toEqual(['reject']);
});

test('W3-4 等待 owner 決定 → 只有指定 owner 有「建立專案」「退回重做」', () => {
  const p = prop({ status: 'awaiting_owner', document: DOC });
  expect(keys(p, bob)).toEqual(['create', 'return', 'reject']);
  expect(keys(p, alice)).toEqual(['reject']);
  expect(keys(p, carol)).toEqual(['reject']);
  expect(keys(p, dave)).toEqual([]);
});

test('W3-4 可拒絕的狀態與身分：待受理、規劃中、等待回答、等待 owner 決定、失敗；提案人、指定 owner、project_creator', () => {
  expect([...REJECTABLE].sort()).toEqual(['awaiting_owner', 'failed', 'needs_input', 'pending', 'planning']);
  for (const s of REJECTABLE) for (const me of [alice, bob, carol]) expect(keys(prop({ status: s }), me), `${s}`).toContain('reject');
  for (const s of ['created', 'drafted', 'rejected']) for (const me of [alice, bob, carol]) expect(keys(prop({ status: s, spec_id: SPEC }), me), s).not.toContain('reject');
  expect(keys(prop({ status: 'failed' }), dave)).toEqual([]);
});

test('W3-4 已建立／草稿完成 → 連到規格頁；已拒絕沒有任何動作', () => {
  const created = prop({ status: 'created', project_id: PROJECT, spec_id: SPEC });
  expect(proposalActions(created, bob)).toEqual([{ key: 'open_spec', label: '前往新專案的規格頁', href: `/specs/${SPEC}` }]);
  expect(proposalActions(prop({ status: 'drafted', project_id: PROJECT, spec_id: SPEC }), alice, 'operator'))
    .toEqual([{ key: 'open_spec', label: '前往規格頁看新草稿', href: `/specs/${SPEC}` }]);
  expect(keys(prop({ status: 'rejected' }), bob)).toEqual([]);
  expect(keys(prop({ status: 'created', spec_id: null }), bob), 'no link without a spec').toEqual([]);
});

test('W3-4 沒登入資料（me 還沒載入）時沒有任何動作', () => {
  expect(keys(prop({ status: 'awaiting_owner' }), undefined as unknown as Me)).toEqual([]);
});

test('W3-4 畫面只出現可用的動作按鈕', () => {
  const p = prop({ status: 'awaiting_owner', document: DOC });
  const owner = view(p, bob);
  for (const id of ['proposal-create', 'proposal-return', 'proposal-reject']) expect(owner).toContain(`data-testid="${id}"`);
  const proposer = view(p, alice);
  expect(proposer).not.toContain('data-testid="proposal-create"');
  expect(proposer).not.toContain('data-testid="proposal-return"');
  expect(proposer).toContain('data-testid="proposal-reject"');
  const stranger = view(p, dave);
  expect(stranger).not.toContain('data-testid="proposal-reject"');
  expect(stranger).toContain('data-testid="proposal-no-actions"');
  const created = view(prop({ status: 'created', project_id: PROJECT, spec_id: SPEC }), bob);
  expect(created).toContain(`href="/specs/${SPEC}"`);
});

test('W3-4 等待回答時顯示 agent 的問題：選項題顯示選項，文字題顯示輸入框；不能回答的人只看得到題目', () => {
  const single = view(prop({ status: 'needs_input', question: SINGLE }), alice);
  expect(single).toContain('要支援幾家店？');
  expect(single.match(/type="radio"/g)).toHaveLength(2);
  expect(single).toContain('data-testid="proposal-answer-submit"');
  const multi = view(prop({ status: 'needs_input', question: MULTI }), alice);
  expect(multi.match(/type="checkbox"/g)).toHaveLength(3);
  expect(multi).toContain('請選 1 到 2 項');
  const text = view(prop({ status: 'needs_input', question: TEXT }), alice);
  expect(text).toContain('data-testid="proposal-answer-text"');
  const watcher = view(prop({ status: 'needs_input', question: SINGLE }), carol);
  expect(watcher).toContain('要支援幾家店？');
  expect(watcher).not.toContain('data-testid="proposal-answer-submit"');
});

test('W3-4 回答的檢查與送出內容照題型', () => {
  expect(answerProblem(SINGLE, [], '')).toBe('請選一個選項。');
  expect(answerProblem(SINGLE, ['2'], '')).toBeNull();
  expect(answerProblem(MULTI, [], '')).toBe('請選 1 到 2 項。');
  expect(answerProblem(MULTI, ['1', '2', '3'], '')).toBe('請選 1 到 2 項。');
  expect(answerProblem(MULTI, ['1', '3'], '')).toBeNull();
  expect(answerProblem({ ...MULTI, min_select: undefined, max_select: undefined }, ['1', '2', '3'], ''), 'default bounds: 1..count').toBeNull();
  expect(answerProblem(TEXT, [], '  ')).toBe('請輸入回答。');
  expect(answerProblem(TEXT, [], '五萬')).toBeNull();
  expect(answerBody(SINGLE, ['2'], '補充', 7)).toEqual({ expected_version: 7, selected: ['2'], text: '補充' });
  expect(answerBody(SINGLE, ['2'], '  ', 7), 'blank note is not sent').toEqual({ expected_version: 7, selected: ['2'] });
  expect(answerBody(TEXT, ['1'], ' 五萬 ', 7), 'text questions send no selection').toEqual({ expected_version: 7, text: '五萬' });
});

test('W3-4 確認文字寫明對象與後果', () => {
  const p = prop({ status: 'awaiting_owner', document: DOC });
  expect(confirmText('create', p)).toContain('訂便當系統');
  expect(confirmText('create', p)).toContain('Planka 看板');
  expect(confirmText('create', p)).toContain('專案');
  expect(confirmText('create', p)).toContain('owner');
  expect(confirmText('reject', p)).toContain('做一個訂便當系統');
  expect(confirmText('reject', p)).toContain('不能復原');
  expect(confirmText('return', p)).toContain('重新規劃');
});

test('W3-4 錯誤一律是看得懂的中文；409 說明資料已被別人更新', () => {
  const e = (status: number, code: string) => errorText(new ApiError(status, code, 'raw english'));
  expect(e(409, 'version_conflict')).toContain('資料已被別人更新');
  for (const [status, code] of [[0, 'offline'], [403, 'forbidden'], [404, 'not_found'], [400, 'validation_failed'], [422, 'validation_failed'],
    [422, 'secret_detected'], [409, 'consent_required'], [409, 'target_not_checked'], [415, 'unsupported_type'], [409, 'idempotency_conflict'],
    [502, 'board_creation_failed'], [500, 'artifact_tampered'], [500, 'internal']] as [number, string][]) {
    expect(e(status, code), code).toMatch(/[一-鿿]/);
    expect(e(status, code), code).not.toContain('raw english');
  }
  expect(e(422, 'secret_detected')).toContain('機密');
  expect(e(502, 'board_creation_failed')).toContain('再按一次');
  expect(e(418, 'teapot')).toBe('操作失敗（teapot）');
});

// ---------------------------------------------------------------- W3-5 AiDraftButton
test('W3-5 請 AI 起草：operator／owner 才看得到；沒有 specId 是「起草」，有是「修改」', () => {
  expect(canAskDraft('operator')).toBe(true);
  expect(canAskDraft('owner')).toBe(true);
  for (const r of ['viewer', null, undefined, '']) expect(canAskDraft(r), String(r)).toBe(false);
  const render = (props: P) => renderToStaticMarkup(createElement(AiDraftButton, { projectId: PROJECT, go: noop, ...props }));
  expect(render({ role: 'viewer' })).toBe('');
  expect(render({ role: null })).toBe('');
  expect(render({ role: 'operator' })).toContain('請 AI 起草');
  expect(render({ role: 'operator' })).toContain('data-testid="ai-draft-open"');
  expect(render({ role: 'owner', specId: SPEC })).toContain('請 AI 修改');
});

test('W3-5 起草進度：進行中 → 完成導向規格頁；失敗顯示原因；有問題時引導到提案頁', () => {
  const base = { project_id: PROJECT, spec_id: SPEC };
  expect(draftProgress(prop({ ...base, status: 'planning' }))).toEqual({ kind: 'working', text: 'AI 正在起草，完成後會自動帶你到規格頁。' });
  expect(draftProgress(prop({ ...base, status: 'planning', failures: 1, reason: 'invalid_proposal' })).text).toContain('第 1 次');
  expect(draftProgress(prop({ ...base, status: 'drafted', revision_id: PID }))).toEqual({ kind: 'done', to: `/specs/${SPEC}` });
  const failed = draftProgress(prop({ ...base, status: 'failed', reason: 'provider_failed' }));
  expect(failed.kind).toBe('failed');
  expect(failed.text).toContain(reasonText('provider_failed'));
  expect(draftProgress(prop({ ...base, status: 'needs_input', question: TEXT }))).toEqual({ kind: 'question', text: 'AI 有問題要先問清楚，請到提案頁回答。', to: `/proposals/${PID}` });
  expect(draftProgress(prop({ ...base, status: 'rejected' })).kind).toBe('failed');
});

// ---------------------------------------------------------------- W3-6 SpecAuthorLabel
test('W3-6 AI 起草的版本顯示「AI 起草」，滑過顯示 agent 識別；人寫的不顯示任何東西', () => {
  const render = (props: P) => renderToStaticMarkup(createElement(SpecAuthorLabel, props));
  const ai = render({ authorKind: 'agent', authorAgentId: AGENT });
  expect(ai).toContain('AI 起草');
  expect(ai).toContain('data-testid="spec-author-ai"');
  expect(ai).toContain(`title="由 agent ${AGENT} 起草`);
  expect(render({ authorKind: 'agent', authorAgentId: null })).toContain('AI 起草');
  expect(render({ authorKind: 'user', authorAgentId: null })).toBe('');
  expect(render({ authorKind: null })).toBe('');
  expect(render({})).toBe('');
});

// ---------------------------------------------------------------- W3-7 note
test('W3-7 提案頁與 AI 草稿旁都有「AI 起草的規格一樣要 owner 核准才會派工」', () => {
  expect(AI_APPROVAL_NOTE).toBe('AI 起草的規格和人寫的一樣，要 owner 核准後才會建立任務、派工。');
  expect(view(prop({ status: 'awaiting_owner', document: DOC }), bob)).toContain(AI_APPROVAL_NOTE);
  expect(view(prop({ status: 'created', project_id: PROJECT, spec_id: SPEC }), bob)).toContain(AI_APPROVAL_NOTE);
  expect(renderToStaticMarkup(createElement(SpecAuthorLabel, { authorKind: 'agent', authorAgentId: AGENT }))).toContain(AI_APPROVAL_NOTE);
});
