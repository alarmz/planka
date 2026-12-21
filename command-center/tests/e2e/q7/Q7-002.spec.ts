// Q7-002 在 Planka 卡片上用 /cc 指令指定 agent 與回答問題 (ADR-0020 §4, ADR-0021; development regression, not in the frozen catalog).
// Given 六欄看板、同專案兩個開發 agent、與 operator 對應的 Planka 帳號
// When 該帳號在卡片留言 /cc help、/cc assign <帳號>、（agent 提問後）/cc answer 9、/cc answer 1
// Then 每則指令都有一則系統回覆；assign 把任務指定給該 agent、而且真的由它領取；
//      不合題目的答案被拒絕且問題仍開著；正確答案讓卡片離開「等待處理」、任務續跑到 REVIEW_QUEUED，答案記在 operator 名下
import { test, expect } from '../support/fixtures';
import { engineAdmin, engineLogin, PlankaS1, pollUntil, s1Env, seedBoard } from '../support/s1';
import { attemptsOf, heldTask, command, registerFleetAgent, startFleetRunner, stopFleetRunner, tmpDir } from '../support/s2';

test('Q7-002 | 卡片留言 /cc 指令：指定 agent、回答問題', {
  annotation: [{ type: 'case_id', description: 'Q7-002' }, { type: 'requirement_id', description: 'ADR-0020' }],
}, async ({ request }) => {
  test.setTimeout(420_000);
  const label = `Q7-002-${Date.now()}`;
  const seeded = await seedBoard(request, label);
  const pk = await PlankaS1.login(request); // the Planka admin; env-up links this Planka user to the test operator
  const waiting = String((await pk.post(`/api/boards/${seeded.boardId}/lists`, { type: 'active', name: '等待處理', position: 65536 * 6 })).item.id);
  engineAdmin('board-add-waiting', '--project-id', seeded.projectId, '--list-id', waiting);
  const op = await engineLogin(request, 'operator');
  const dir = tmpDir('q7-002');
  const a = registerFleetAgent(dir, 'codex-ai01', [seeded.projectId], ['dev']);
  const b = registerFleetAgent(dir, 'codex-ai02', [seeded.projectId], ['dev']);
  const held = await heldTask(op, seeded.projectId, `${label} 卡片指令`);
  const cardId = String((await pollUntil(() => op.task(held.id), (t) => !!t.planka_card_id, { timeoutMs: 60_000, message: 'the task has a card' })).planka_card_id);

  /** Post a comment as the operator's Planka user and wait for the system reply that carries its marker. */
  const say = async (text: string) => {
    const mine = (await pk.post(`/api/cards/${cardId}/comments`, { text })).item;
    const reply = (await pollUntil(() => pk.comments(cardId), (cs) => cs.some((c) => c.text.includes(`cc-reply:${mine.id}`)),
      { timeoutMs: 60_000, message: `system reply to "${text}"` })).find((c) => c.text.includes(`cc-reply:${mine.id}`))!;
    expect(reply.userId, 'the reply is written by the service account').toBe(s1Env().CC_PLANKA_SERVICE_USER_ID);
    return reply.text;
  };

  try {
    startFleetRunner(a, 'success');
    startFleetRunner(b, 'ask_then_success');
    await pollUntil(() => op.get(`/tasks/${held.id}/eligible-agents`),
      (r) => r.status === 200 && r.body.items.filter((x: { eligible?: boolean }) => x.eligible !== false).length >= 2,
      { timeoutMs: 60_000, message: 'both agents are online and eligible' });

    expect(await say('/cc help'), 'help lists the commands').toContain('/cc answer');

    await say(`/cc assign ${b.unixUser}`);
    const pinned = await op.task(held.id);
    expect(pinned.pinned_agent, 'the card command pinned the task').toBe(b.agentId);

    expect((await command(op, held.id, 'ready')).status).toBe(200);
    const asked = await pollUntil(() => op.task(held.id), (t) => t.state === 'NEEDS_ATTENTION',
      { timeoutMs: 120_000, message: 'the pinned agent asks its question' });
    expect(attemptsOf(held.id).map((x) => x.agent_id), 'only the pinned agent worked on it').toEqual([b.agentId]);
    await pollUntil(() => pk.card(cardId), (c) => c.listId === waiting, { timeoutMs: 60_000, message: 'the card is in 等待處理' });
    await pollUntil(() => pk.comments(cardId), (cs) => cs.some((c) => c.text.includes(`cc-question:${asked.open_question_id}`)),
      { timeoutMs: 60_000, message: 'the question is on the card' });

    expect(await say('/cc answer 9'), 'an option that does not exist is refused').toContain('答案不符合題目要求');
    expect((await op.task(held.id)).open_question_id, 'the question stays open').toBe(asked.open_question_id);

    await say('/cc answer 1');
    await pollUntil(() => op.task(held.id), (t) => t.state === 'REVIEW_QUEUED',
      { timeoutMs: 150_000, message: 'after the card answer the agent finishes the dev stage' });
    const qs = (await op.get(`/tasks/${held.id}/questions`)).body.items as { state: string; answer: { selected: string[] }; answered_by_username: string }[];
    expect(qs.map((q) => [q.state, q.answer?.selected, q.answered_by_username])).toEqual([['answered', ['1'], s1Env().CC_OPERATOR_USERNAME]]);
    expect(attemptsOf(held.id).map((x) => [x.state, x.agent_id])).toEqual([['needs_input', b.agentId], ['succeeded', b.agentId]]);
    await pollUntil(() => pk.card(cardId), (c) => c.listId === seeded.lists.review, { timeoutMs: 60_000, message: 'the card left 等待處理' });
  } finally {
    stopFleetRunner(a);
    stopFleetRunner(b);
  }
});
