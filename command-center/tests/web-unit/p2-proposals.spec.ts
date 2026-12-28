// W3 (ADR-0022 畫面): the parts of web/src/p2-proposals.tsx that need no browser and no Engine. Pure functions are called
// directly; presentational components are rendered to static markup. The numbers W3-1 … W3-7 are the items of
// docs/dev/tickets/p2/W3.md「要做到的」. The full flows are tests/e2e/ui/G7-1*.spec.ts (run by the integrator).
import { expect, test } from '@playwright/test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ApiError } from '../../web/src/api';
// The root tsconfig has no `jsx` option (TS6142); web/src itself is type-checked by `npx tsc -p web`.
// @ts-ignore TS6142
import { AiDraftButton, AI_APPROVAL_NOTE, ANSWER_MAX, answerBody, answerProblem, ATTACH_MAX, ATTACH_MAX_BYTES, ATTACH_NOTICE, AuxProblem, auxState, awaitingFresh, canAskDraft, canPickTarget, canPropose, ConfirmPanel, confirmText, decisionBody, draftDoneText, draftProgress, DraftStatusLine, draftWatch, errorText, isSpecDraftRequest, mustForget, newEntry, OwnerField, ownerOptions, ownerProblem, ownerSummary, personLabel, pinDecision, pinProblem, planUploads, pollMs, proposalActions, ProposalList, ProposalView, REJECTABLE, reasonText, resultUnknown, roleAuxState, sourceLabel, SpecAuthorLabel, STATUS_LABEL, statusLabel, storeLocked, submissionKeys, submitBody, taskRows, textProblem, TEXT_MAX } from '../../web/src/p2-proposals';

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
  // RW3 測試有效性 (U62): every row carries its own source, owner and time
  const rows = html.split('data-testid="proposal-row"').slice(1);
  const when = new Date('2026-12-26T01:02:03Z').toLocaleString('zh-TW', { hour12: false });
  for (const row of rows) expect(row, 'each row shows the time').toContain(when);
  expect(rows[0]).toContain('>人<');
  expect(rows[0]).toContain('bob');
  expect(rows[1]).toContain('>agent<');
  expect(rows[1], 'the second proposal is owned by the viewer').toContain('>你<');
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
    'project_access_denied', 'attachment_unavailable', 'proposer_unavailable', 'artifact_tampered', 'unsupported_type', 'cancel',
    'deadline_exceeded', 'no_progress']) {
    expect(reasonText(r), r).toMatch(/[一-鿿]/);
    expect(reasonText(r), r).not.toContain(r);
  }
  expect(reasonText('cycle')).toContain('循環');
  expect(reasonText('secret_detected')).toContain('機密');
  // FIX-W3 minor「已知錯誤仍只顯示代碼」: the two ways the Engine stops a planning attempt, with what to do next
  expect(reasonText('deadline_exceeded')).toContain('時間上限');
  expect(reasonText('no_progress')).toContain('沒有進度');
  for (const r of ['deadline_exceeded', 'no_progress']) expect(reasonText(r), r).toContain('重新提出');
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
  // RW3 測試有效性 (U139): the prerequisite and parent columns, by title
  const task = (key: string) => html.split(`data-key="${key}"`)[1].split('</tr>')[0];
  expect(task('api')).toContain('>無<');
  expect(task('ui-list')).toContain('訂單 API、ghost');
  expect(task('ui-list')).toContain('>訂單畫面<');
});

test('W3-3 失敗的提案顯示中文原因；規劃中但上一次失敗也說明', () => {
  const failed = view(prop({ status: 'failed', reason: 'cycle', failures: 3 }), alice);
  expect(failed).toContain('data-testid="proposal-reason"');
  expect(failed, 'RW3 測試有效性 (U151): the sentence itself, not whatever reasonText returns').toContain('失敗原因：任務清單的前置關係形成循環');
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
  expect(proposalActions(created, bob, 'owner')).toEqual([{ key: 'open_spec', label: '前往新專案的規格頁', href: `/specs/${SPEC}` }]);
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
  const created = view(prop({ status: 'created', project_id: PROJECT, spec_id: SPEC }), bob, { projectRole: 'owner' });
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
  // FIX-W3 #3: the page is never changed for the person, so the text no longer promises it
  expect(draftProgress(prop({ ...base, status: 'planning' }))).toEqual({ kind: 'working', text: 'AI 正在起草。完成後這裡會出現「載入新版本」，不會自動換頁。' });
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
  // RW3 測試有效性 (U332): the sentence is visible text, not only a title attribute
  expect(view(prop({ status: 'planning' }), alice)).toContain(`data-testid="proposal-approval-note">${AI_APPROVAL_NOTE}</p>`);
  expect(renderToStaticMarkup(createElement(AiDraftButton, { projectId: PROJECT, role: 'operator', go: noop })))
    .toContain(`data-testid="ai-draft-note">${AI_APPROVAL_NOTE}</span>`);
});

// ================================================================ FIX-W3 (docs/dev/reviews/P2-RW3.result.md)
// Each test below fails when the fix it names is reverted.
const UPDATED = '這個提案在你確認之前已經被更新';
const buttonHtml = (html: string, testid: string) => html.match(new RegExp(`<button[^>]*data-testid="${testid}"[^>]*>`))?.[0] ?? '';

// ---------------------------------------------------------------- #1 the confirmation is pinned to what the person read
test('FIX-W3 #1 確認框固定在開啟當下的版本：送出的是那個版本，不是輪詢後的新版本', () => {
  const seen = prop({ status: 'awaiting_owner', version: 5, document: DOC });
  const pin = pinDecision('create', seen);
  expect(pin).toEqual({ action: 'create', id: PID, version: 5, text: confirmText('create', seen) });
  expect(decisionBody(pin, ''), 'the version that was on screen').toEqual({ expected_version: 5 });
  expect(decisionBody(pinDecision('return', seen), ' 任務拆細一點 ')).toEqual({ expected_version: 5, feedback: '任務拆細一點' });
  expect(decisionBody(pinDecision('reject', seen), '不該送出')).toEqual({ expected_version: 5 });
});

test('FIX-W3 #1 版本、提案或資格變了：確認取消並請使用者重看；同一版本才可以送', () => {
  const seen = prop({ status: 'awaiting_owner', version: 5, document: DOC });
  const pin = pinDecision('create', seen);
  expect(pinProblem(pin, seen, proposalActions(seen, bob))).toBeNull();
  // 另一個分頁退回重做，新草稿回到 awaiting_owner：名稱相同、內容換過、版本不同
  const redone = prop({ status: 'awaiting_owner', version: 7, document: { ...DOC, content_markdown: '# 完全不同的內容' } });
  const stale = pinProblem(pin, redone, proposalActions(redone, bob));
  expect(stale).toContain(UPDATED);
  expect(stale).toContain('版本 5');
  expect(stale).toContain('版本 7');
  expect(stale).toContain('沒有送出');
  // 退回後還在規劃中：建立的資格沒了（拒絕的資格還在，但版本不同）
  const planning = prop({ status: 'planning', version: 6 });
  expect(pinProblem(pin, planning, proposalActions(planning, bob))).toContain(UPDATED);
  expect(pinProblem(pinDecision('reject', seen), planning, proposalActions(planning, bob)), 'still rejectable, but not what was read').toContain(UPDATED);
  // 版本沒變但資格沒了（例如身分資料換了）
  expect(pinProblem(pin, seen, proposalActions(seen, alice))).toContain('不能再做這個操作');
  expect(pinProblem(pin, prop({ id: SPEC, status: 'awaiting_owner', version: 5 }), proposalActions(seen, bob)), 'another proposal').not.toBeNull();
});

test('FIX-W3 #1 確認框：過期時沒有「確定」按鈕，只剩說明與關閉；沒過期時顯示開啟當下的文字', () => {
  const seen = prop({ status: 'awaiting_owner', version: 5, document: DOC });
  const pin = pinDecision('create', seen);
  const panel = (problem: string | null) => renderToStaticMarkup(createElement(ConfirmPanel, { pin, problem, busy: false, feedback: '',
    onFeedback: noop, error: null, onYes: noop, onNo: noop }));
  const ok = panel(null);
  expect(ok).toContain('data-testid="proposal-confirm-yes"');
  expect(ok).toContain('訂便當系統');
  const stale = panel(`${UPDATED}（測試）`);
  expect(stale).toContain('data-testid="proposal-confirm-stale"');
  expect(stale).toContain(UPDATED);
  expect(stale).not.toContain('data-testid="proposal-confirm-yes"');
  expect(stale).toContain('data-testid="proposal-confirm-no"');
});

// ---------------------------------------------------------------- #2 / #8 who the proposal goes to
const U = (id: string, username: string, display_name: string | null = null, disabled = false) => ({ id, username, display_name, disabled });
const ADMIN = { id: ALICE, roles: ['user_admin'], owns_projects: true };
const ownerField = (me: Me, choice: P, extra: P = {}) => renderToStaticMarkup(createElement(OwnerField, { me, choice, onChoice: noop, query: '',
  onQuery: noop, users: [], state: 'ready', hasMore: false, onMore: noop, onRetry: noop, ...extra }));

test('FIX-W3 #2 已選的 owner 不會因為搜尋結果不含他而從選單消失', () => {
  const picked = { id: BOB, label: 'Bob（bob）' };
  expect(ownerOptions([U(CAROL, 'carol')], ALICE, picked), 'the search no longer lists bob').toEqual([picked, { id: CAROL, label: 'carol' }]);
  expect(ownerOptions([U(BOB, 'bob', 'Bob'), U(CAROL, 'carol')], ALICE, picked), 'listed once').toEqual([picked, { id: CAROL, label: 'carol' }]);
  expect(ownerOptions([U(ALICE, 'alice'), U(DAVE, 'dave', null, true), U(CAROL, 'carol', 'Carol')], ALICE, null), 'not me, not disabled accounts')
    .toEqual([{ id: CAROL, label: 'Carol（carol）' }]);
  const html = ownerField(ADMIN, { mode: 'user', ...picked }, { query: 'car', users: [U(CAROL, 'carol')] });
  expect(html, 'the select still shows the person the form will send').toMatch(new RegExp(`<option value="${BOB}" selected="">Bob（bob）</option>`));
  expect(html).toContain('data-testid="proposal-owner-summary"');
  expect(html).toContain('這個提案會交給「Bob（bob）」');
});

test('FIX-W3 #2 送出前把對象寫清楚', () => {
  expect(ownerSummary({ mode: 'self' })).toBe('這個提案會由你自己決定要不要建立專案，建立後你是專案 owner。');
  expect(ownerSummary({ mode: 'user', id: BOB, label: 'Bob（bob）' })).toBe('這個提案會交給「Bob（bob）」：對方看得到構想與附件，由對方決定要不要建立專案，建立後對方是專案 owner。');
  expect(ownerSummary({ mode: 'username', username: ' bob ' })).toBe('這個提案會交給帳號「bob」：對方看得到構想與附件，由對方決定要不要建立專案，建立後對方是專案 owner。');
  expect(ownerSummary({ mode: 'username', username: ' ' })).toBe('還沒輸入對方的帳號名稱。');
});

test('FIX-W3 #8 沒有 user_admin 的提案人：選「我自己」或輸入對方的帳號名稱', () => {
  const self = ownerField(alice, { mode: 'self' });
  expect(self).toContain('data-testid="proposal-owner-self"');
  expect(self).toContain('data-testid="proposal-owner-other"');
  expect(self).not.toContain('data-testid="proposal-owner-username"');
  expect(self, 'no directory for people who may not read it').not.toContain('data-testid="proposal-owner"');
  const other = ownerField(alice, { mode: 'username', username: 'bob' });
  expect(other).toMatch(/<input[^>]*data-testid="proposal-owner-username"[^>]*value="bob"/);
  expect(other).toContain('帳號「bob」');
  const admin = ownerField(ADMIN, { mode: 'self' });
  expect(admin, 'user_admin keeps the directory').toContain('data-testid="proposal-owner"');
  expect(admin).not.toContain('data-testid="proposal-owner-username"');
  expect(ownerProblem({ mode: 'username', username: '  ' })).toBe('請輸入對方的帳號名稱，或改選「我自己」。');
  expect(ownerProblem({ mode: 'username', username: 'bob' })).toBeNull();
  expect(ownerProblem({ mode: 'self' })).toBeNull();
});

test('FIX-W3 #8 送出內容：owner_username 與 owner_id 只會擇一；找不到帳號的 400 有專屬說明', () => {
  const base = { idea: 'x', targetId: '', attachmentIds: [], consent: false };
  expect(submitBody({ ...base, ownerId: '', ownerUsername: ' bob ' })).toEqual({ idea: 'x', owner_username: 'bob' });
  expect(submitBody({ ...base, ownerId: BOB, ownerUsername: 'carol' }), 'never both').toEqual({ idea: 'x', owner_id: BOB });
  expect(submitBody({ ...base, ownerId: '', ownerUsername: '  ' })).toEqual({ idea: 'x' });
  expect(errorText(new ApiError(400, 'validation_failed', 'raw', { field: 'owner_username' }))).toBe('找不到這個帳號，或帳號已停用。請確認帳號名稱完全相同後再試。');
  expect(errorText(new ApiError(400, 'validation_failed', 'raw')), 'other 400s keep the general text').not.toContain('找不到這個帳號');
});

test('FIX-W3 minor 使用者目錄：載入中、失敗（可重試）、沒有資料、還有下一頁', () => {
  expect(ownerField(ADMIN, { mode: 'self' }, { state: 'loading' })).toContain('data-testid="proposal-owner-loading"');
  const failed = ownerField(ADMIN, { mode: 'self' }, { state: 'error' });
  expect(failed).toContain('讀不到使用者清單');
  expect(failed).toContain('data-testid="proposal-owner-problem-retry"');
  expect(ownerField(ADMIN, { mode: 'self' })).toContain('沒有符合的其他帳號');
  expect(ownerField(ADMIN, { mode: 'self' }, { users: [U(BOB, 'bob')], hasMore: true })).toContain('data-testid="proposal-owner-more"');
  expect(ownerField(ADMIN, { mode: 'self' }, { users: [U(BOB, 'bob')] })).not.toContain('data-testid="proposal-owner-more"');
});

// ---------------------------------------------------------------- #3 a finished draft never replaces the page by itself
test('FIX-W3 #3 AI 修改完成：顯示「AI 草稿已完成（版本 N）」與「載入新版本」，提醒未儲存的內容會消失', () => {
  expect(draftDoneText(4)).toBe('AI 草稿已完成（版本 4）。');
  expect(draftDoneText(null), 'the revision number could not be read').toBe('AI 草稿已完成。');
  const done = prop({ status: 'drafted', project_id: PROJECT, spec_id: SPEC, revision_id: PID });
  expect(draftProgress(done)).toEqual({ kind: 'done', to: `/specs/${SPEC}` });
  const line = (extra: P) => renderToStaticMarkup(createElement(DraftStatusLine, { current: done, revision: 4, samePage: true, go: noop, onLoad: noop, ...extra }));
  const same = line({});
  expect(same).toContain('AI 草稿已完成（版本 4）。');
  expect(same).toMatch(/<button[^>]*data-testid="ai-draft-load"[^>]*>載入新版本<\/button>/);
  expect(same).toContain('data-testid="ai-draft-unsaved"');
  expect(same).toContain('尚未儲存的內容');
  expect(same, 'nothing happens on its own').not.toContain('正在帶你到規格頁');
  expect(line({ samePage: false })).toMatch(/<button[^>]*data-testid="ai-draft-load"[^>]*>前往規格頁看新草稿<\/button>/);
  expect(draftProgress(prop({ status: 'planning', project_id: PROJECT })).text).not.toContain('自動帶你');
});

// ---------------------------------------------------------------- #4 retry keys
test('FIX-W3 #4 重試用的 key：確定受理或確定被拒之後換新；只有結果不明的同一次操作沿用', () => {
  const body = { note: '為訂單匯出寫一份規格', spec_id: SPEC };
  const keys4 = submissionKeys();
  const first = keys4.keyFor(body);
  expect(first).toMatch(/^web-[0-9a-f-]{36}$/);
  expect(keys4.keyFor(body), 'pressing again before any answer').toBe(first);
  keys4.settle(new ApiError(0, 'offline', 'x'));
  expect(keys4.keyFor(body), 'the response was lost: the same operation').toBe(first);
  keys4.settle(new ApiError(502, 'internal', 'x'));
  expect(keys4.keyFor(body), 'a 5xx does not say whether it was stored').toBe(first);
  keys4.settle();
  const second = keys4.keyFor(body);
  expect(second, 'accepted (201): the same text later is a new request').not.toBe(first);
  keys4.settle(new ApiError(422, 'secret_detected', 'x'));
  expect(keys4.keyFor(body), 'refused for certain: nothing to retry').not.toBe(second);
  const other = submissionKeys();
  const k = other.keyFor(body);
  expect(other.keyFor({ ...body, note: '另一段說明' }), 'different content is a different operation').not.toBe(k);
  expect(resultUnknown(new ApiError(0, 'offline', 'x'))).toBe(true);
  expect(resultUnknown(new ApiError(500, 'internal', 'x'))).toBe(true);
  for (const s of [400, 403, 404, 409, 415, 422]) expect(resultUnknown(new ApiError(s, 'x', 'x')), String(s)).toBe(false);
});

test('FIX-W3 #4 重試資料不保存送出的全文', () => {
  const secret = 'glpat-THIS-IS-THE-TEXT-THAT-MUST-NOT-BE-KEPT';
  const keys4 = submissionKeys();
  keys4.keyFor({ idea: secret });
  expect(JSON.stringify(keys4.snapshot())).not.toContain(secret);
  expect(keys4.snapshot()).toEqual({ sig: expect.stringMatching(/^[0-9a-z]+:\d+$/), key: expect.stringMatching(/^web-/) });
  keys4.settle();
  expect(keys4.snapshot(), 'nothing is kept once the outcome is known').toBeNull();
});

test('FIX-W3 #4 連不到伺服器的說明不再承諾「重新整理後重送不會重複」，改請先核對清單', () => {
  const text = errorText(new ApiError(0, 'offline', 'x'));
  expect(text).toContain('提案清單');
  expect(text).toContain('核對');
  expect(text).toContain('重新整理頁面之後再送，可能會多建立一筆');
  expect(text).not.toContain('重送不會重複建立');
});

// ---------------------------------------------------------------- #5 answers: 2,000 characters
test('FIX-W3 #5 回答（文字題與選項題的補充）上限 2,000 字：2,000 可以，2,001 不行', () => {
  expect(ANSWER_MAX).toBe(2000);
  const at = 'x'.repeat(2000);
  const over = 'x'.repeat(2001);
  const tooLong = '回答的文字最多 2,000 個字，目前 2,001 個字。';
  expect(answerProblem(TEXT, [], at)).toBeNull();
  expect(answerProblem(TEXT, [], over)).toBe(tooLong);
  expect(answerProblem(SINGLE, ['2'], at)).toBeNull();
  expect(answerProblem(SINGLE, ['2'], over), 'the note of an option question has the same limit').toBe(tooLong);
  expect(answerProblem(MULTI, ['1'], over)).toBe(tooLong);
  expect(answerProblem(TEXT, [], '😀'.repeat(2000)), 'astral characters count once, as on the server').toBeNull();
  expect(view(prop({ status: 'needs_input', question: TEXT }), alice)).toMatch(/<textarea[^>]*data-testid="proposal-answer-text"[^>]*maxLength="2000"/i);
});

test('FIX-W3 #5 回答被伺服器拒絕（422）的說明：2,000 字與機密內容，不再說 20,000 字', () => {
  const text = errorText(new ApiError(422, 'validation_failed', 'raw'), 'answer');
  expect(text).toContain('2,000');
  expect(text).toContain('機密');
  expect(text).not.toContain('20,000');
  expect(errorText(new ApiError(400, 'validation_failed', 'raw')), 'ideas and feedback keep 20,000').toContain('20,000');
});

// ---------------------------------------------------------------- #6 attachments
test('FIX-W3 #6 選檔時先擋：超過剩餘數量、超過 5 MiB、不是純文字的檔案都不上傳', () => {
  expect(ATTACH_MAX).toBe(10);
  expect(ATTACH_MAX_BYTES).toBe(5 * 1024 * 1024);
  const f = (name: string, size = 10, type = 'text/plain') => ({ name, size, type });
  const eleven = Array.from({ length: 11 }, (_, i) => f(`n${i}.txt`));
  const all = planUploads(eleven, 0);
  expect(all.take).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  expect(all.refused).toEqual(['n10.txt：最多 10 個附件，這個檔案沒有上傳。']);
  const some = planUploads(eleven.slice(0, 3), 8);
  expect(some.take, '8 already attached: two more').toEqual([0, 1]);
  expect(some.refused).toHaveLength(1);
  const big = planUploads([f('big.md', ATTACH_MAX_BYTES + 1, 'text/markdown'), f('ok.md', ATTACH_MAX_BYTES, 'text/markdown')], 0);
  expect(big.take, 'the oversized file does not use up a slot').toEqual([1]);
  expect(big.refused).toEqual(['big.md：超過 5 MiB 上限，這個檔案沒有上傳。']);
  const kinds = planUploads([f('a.png', 10, 'image/png'), f('b.MD', 10, ''), f('c', 10, 'text/markdown'), f('d.pdf', 10, '')], 0);
  expect(kinds.take).toEqual([1, 2]);
  expect(kinds.refused).toEqual(['a.png：只接受純文字（.txt）或 Markdown（.md），這個檔案沒有上傳。', 'd.pdf：只接受純文字（.txt）或 Markdown（.md），這個檔案沒有上傳。']);
  expect(planUploads([f('x.txt')], 10)).toEqual({ take: [], refused: ['x.txt：最多 10 個附件，這個檔案沒有上傳。'] });
});

test('FIX-W3 #6 存放專案：上傳中與已有檔案存進去之後都鎖定；畫面講清楚讀權、留存與「取消只是不引用」', () => {
  expect(storeLocked(false, 0)).toBe(false);
  expect(storeLocked(true, 0), 'while the first upload is on its way').toBe(true);
  expect(storeLocked(false, 1), 'something was stored there, even if it is no longer listed').toBe(true);
  expect(ATTACH_NOTICE).toContain('一選就會上傳');
  expect(ATTACH_NOTICE).toContain('viewer');
  expect(ATTACH_NOTICE).toContain('只是不引用');
  expect(ATTACH_NOTICE).toContain('仍留在該專案的附件裡');
});

test('FIX-W3 minor 非 UTF-8 的文字檔（415 type_mismatch）與過大的檔案有中文說明；附件是下載檢閱不是預覽', () => {
  expect(errorText(new ApiError(415, 'type_mismatch', 'raw'))).toContain('UTF-8');
  expect(errorText(new ApiError(415, 'type_mismatch', 'raw'))).not.toContain('type_mismatch');
  expect(errorText(new ApiError(413, 'too_large', 'raw'))).toContain('5 MiB');
  expect(ATTACH_NOTICE).not.toContain('預覽');
  expect(ATTACH_NOTICE).toContain('下載');
});

// ---------------------------------------------------------------- #7 the draft request can no longer be read
test('FIX-W3 #7 起草後查詢被拒（403／404）：不再顯示進行中；首次查詢斷線時明講還沒確認', () => {
  const sent = prop({ status: 'planning', project_id: PROJECT, spec_id: SPEC });
  expect(draftWatch(null, {})).toEqual({ kind: 'none' });
  expect(draftWatch(sent, {}), 'the 201 answer until the first read').toEqual({ kind: 'watching', current: sent, unconfirmed: false });
  for (const status of [403, 404]) expect(draftWatch(sent, { error: new ApiError(status, 'x', 'x') }), String(status)).toEqual({ kind: 'denied' });
  expect(draftWatch(sent, { error: new ApiError(0, 'offline', 'x') })).toEqual({ kind: 'watching', current: sent, unconfirmed: true });
  const live = prop({ status: 'failed', reason: 'cycle', project_id: PROJECT });
  expect(draftWatch(sent, { data: live })).toEqual({ kind: 'watching', current: live, unconfirmed: false });
  expect(draftWatch(sent, { data: prop({ id: SPEC, status: 'drafted' }) }), 'never the previous request\'s last answer')
    .toEqual({ kind: 'watching', current: sent, unconfirmed: false });
  const line = renderToStaticMarkup(createElement(DraftStatusLine, { current: sent, unconfirmed: true, samePage: true, go: noop, onLoad: noop }));
  expect(line).toContain('data-testid="ai-draft-unconfirmed"');
  expect(line).toContain('連不到伺服器');
  expect(line).toContain('重試');
});

// ---------------------------------------------------------------- minors
test('FIX-W3 minor 輔助查詢：載入中、失敗、完成是三種不同的狀態；失敗有重試', () => {
  expect(auxState({})).toBe('loading');
  expect(auxState({ error: new ApiError(0, 'offline', 'x') })).toBe('error');
  expect(auxState({ data: { id: ALICE } })).toBe('ready');
  expect(auxState({ data: null }), 'an answer that says "nothing"').toBe('ready');
  expect(auxState({ data: {}, error: new ApiError(0, 'offline', 'x') }), 'stale data: the shared warning covers it').toBe('ready');
  expect(roleAuxState({ error: new ApiError(404, 'not_found', 'x') }), 'not a member is an answer, not a failure').toBe('ready');
  expect(roleAuxState({ error: new ApiError(403, 'forbidden', 'x') })).toBe('ready');
  expect(roleAuxState({ error: new ApiError(500, 'internal', 'x') })).toBe('error');
  const html = renderToStaticMarkup(createElement(AuxProblem, { what: '讀不到你的帳號資料。', onRetry: noop, testid: 'me-problem' }));
  expect(html).toContain('data-testid="me-problem"');
  expect(html).toContain('讀不到你的帳號資料。');
  expect(html).toMatch(/<button[^>]*data-testid="me-problem-retry"[^>]*>重試<\/button>/);
});

test('FIX-W3 minor 提案頁：權限還沒確認或查詢失敗時不說「等待他人」「沒有你可以做的動作」', () => {
  const q = prop({ status: 'needs_input', project_id: PROJECT, owner_id: ALICE, question: TEXT });
  const failed = view(q, alice, { projectRole: null, roleState: 'error', onRetry: noop });
  expect(failed).toContain('data-testid="proposal-access-problem"');
  expect(failed).toContain('data-testid="proposal-access-problem-retry"');
  expect(failed).not.toContain('data-testid="proposal-question-waiting"');
  expect(failed).not.toContain('data-testid="proposal-no-actions"');
  const loading = view(q, undefined as unknown as Me, { meState: 'loading' });
  expect(loading).toContain('data-testid="proposal-access-loading"');
  expect(loading).not.toContain('data-testid="proposal-no-actions"');
  const meFailed = view(prop({ status: 'awaiting_owner', document: DOC }), undefined as unknown as Me, { meState: 'error' });
  expect(meFailed).toContain('data-testid="proposal-access-problem"');
  expect(meFailed).not.toContain('data-testid="proposal-no-actions"');
  const ready = view(q, alice, { projectRole: null });
  expect(ready, 'confirmed: really someone else\'s turn').toContain('data-testid="proposal-question-waiting"');
});

test('FIX-W3 minor 已建立的新專案不標成「既有專案的草稿請求」；規格連結只有一條，而且要有專案讀權', () => {
  const created = prop({ status: 'created', project_id: PROJECT, spec_id: SPEC });
  const drafting = prop({ status: 'planning', project_id: PROJECT, spec_id: SPEC });
  const links = (html: string) => html.match(new RegExp(`href="/specs/${SPEC}"`, 'g')) ?? [];
  expect(isSpecDraftRequest(created)).toBe(false);
  expect(isSpecDraftRequest(drafting)).toBe(true);
  expect(isSpecDraftRequest(prop({ status: 'drafted', project_id: PROJECT, spec_id: SPEC }))).toBe(true);
  expect(isSpecDraftRequest(prop({ status: 'awaiting_owner' }))).toBe(false);
  const member = view(created, bob, { projectRole: 'owner' });
  expect(member).not.toContain('既有專案的規格草稿請求');
  expect(links(member), 'one link').toHaveLength(1);
  expect(member).toContain('前往新專案的規格頁');
  // a global project_creator who was not granted the new project
  expect(keys(created, carol, null)).toEqual([]);
  const outsider = view(created, carol, { projectRole: null });
  expect(links(outsider)).toHaveLength(0);
  expect(outsider).toContain('data-testid="proposal-no-spec-access"');
  expect(view(created, carol, { projectRole: null, roleState: 'loading' }), 'not before the role is known').not.toContain('data-testid="proposal-no-spec-access"');
  const draft = view(drafting, alice, { projectRole: 'operator' });
  expect(draft).toContain('這是既有專案的規格草稿請求');
  expect(links(draft)).toHaveLength(1);
  const done = view(prop({ status: 'drafted', project_id: PROJECT, spec_id: SPEC }), alice, { projectRole: 'operator' });
  expect(links(done), 'drafted: one link, in the actions').toHaveLength(1);
  expect(done).toContain('前往規格頁看新草稿');
});

test('FIX-W3 minor 偵測到機密而被拒時要清掉輸入；其他錯誤保留使用者寫的內容', () => {
  expect(mustForget(new ApiError(422, 'secret_detected', 'x'))).toBe(true);
  expect(mustForget(new ApiError(400, 'validation_failed', 'x'))).toBe(false);
  expect(mustForget(new ApiError(0, 'offline', 'x'))).toBe(false);
  expect(mustForget(new ApiError(409, 'version_conflict', 'x'))).toBe(false);
});

test('FIX-W3 minor 所有動作共用一個送出鎖：拒絕送出中不能再送回答；新資料到之前不開放', () => {
  const q = prop({ status: 'needs_input', question: SINGLE, version: 4 });
  expect(buttonHtml(view(q, alice), 'proposal-answer-submit')).not.toContain('disabled');
  expect(buttonHtml(view(q, alice, { busy: 'reject' }), 'proposal-answer-submit'), 'a rejection is on its way').toContain('disabled');
  expect(buttonHtml(view(q, alice, { busy: 'answer' }), 'proposal-reject'), 'and the other way round').toContain('disabled');
  expect(buttonHtml(view(q, alice, { busy: 'refresh' }), 'proposal-answer-submit'), 'waiting for the re-read').toContain('disabled');
  expect(awaitingFresh(5, { version: 4 }), 'the action answered with version 5; the page still shows 4').toBe(true);
  expect(awaitingFresh(5, { version: 5 })).toBe(false);
  expect(awaitingFresh(5, { version: 6 })).toBe(false);
  expect(awaitingFresh(null, { version: 4 })).toBe(false);
  expect(awaitingFresh(5, undefined), 'the proposal can no longer be read').toBe(false);
});

test('FIX-W3 minor 409 的說明不在重新讀取完成前就說「已重新讀取」', () => {
  const text = errorText(new ApiError(409, 'version_conflict', 'x'));
  expect(text).toContain('資料已被別人更新');
  expect(text).not.toContain('畫面已重新讀取');
});

test('FIX-W3 minor /proposals?new=1：可以提案的人直接開表單；不能的人看到清單與一句說明；身分還沒確認先等', () => {
  expect(newEntry(true, 'ready', true)).toBe('open');
  expect(newEntry(true, 'ready', false)).toBe('explain');
  expect(newEntry(true, 'loading', false)).toBe('wait');
  expect(newEntry(true, 'error', false)).toBe('wait');
  expect(newEntry(false, 'ready', true)).toBe('none');
  expect(newEntry(false, 'ready', false)).toBe('none');
});

test('RW3 測試有效性 錯誤訊息各有專屬的意思，不是任何中文都算', () => {
  const e = (status: number, code: string) => errorText(new ApiError(status, code, 'raw english'));
  expect(e(403, 'forbidden')).toContain('沒有做這個操作的權限');
  expect(e(404, 'not_found')).toContain('找不到');
  expect(e(409, 'consent_required')).toContain('同意把附件內容送給模型');
  expect(e(409, 'target_not_checked')).toContain('測試連線');
  expect(e(415, 'unsupported_type')).toContain('.txt');
  expect(e(409, 'idempotency_conflict')).toContain('內容不同');
  expect(e(500, 'artifact_tampered')).toContain('重新上傳');
  expect(e(500, 'internal')).toContain('伺服器發生錯誤');
});
