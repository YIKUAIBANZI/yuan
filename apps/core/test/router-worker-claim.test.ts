import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { fixture } from './m3-fixture.ts';
import { testConfig, waitFor, present } from './helpers.ts';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { readArchive } from '../src/memory/archive.ts';

const claim = 'sleep 命令不在 Bash 放行列表中，无法执行';
it.each(['empty', 'denied', 'pending'])('134 工人自述与账本拒绝分开进入 task_event、tool_summary、get_task：%s', async state => {
  const f = fixture('commit', async (input, adapter) => {
    const handle = await adapter.start(input);
    return { ...handle, result: handle.result.then(result => ({ ...result, lastMessage: claim, rawLastMessage: claim, hasUnmarkedQuestion: false })) };
  });
  if (state !== 'empty') f.ledger.db.prepare('INSERT INTO approvals(id,ticket_id,action,detail,status) VALUES(?,?,?,?,?)').run('evidence', f.ticket.id, 'worker_permission', JSON.stringify({ action: 'push', request: { toolCall: { name: 'Bash', rawInput: { command: 'git push origin main' } } }, reason: 'core 拒绝' }), state);
  await f.execute('start_assignment'); await waitFor(() => f.latest().status === 'completed');
  const inbound = present(f.ledger.pending().find(i => i.source === 'worker'));
  const facts = JSON.parse(inbound.body);
  expect(facts).toMatchObject({ worker_claim: { text: claim, note: '工人自述，未核实' } });
  expect(facts).not.toHaveProperty('last_message');
  expect(facts.denied_actions).toHaveLength(state === 'denied' ? 1 : 0);
  if (state === 'denied') expect(JSON.stringify(facts.denied_actions)).toContain('git push');
  expect(JSON.stringify(facts.denied_actions)).not.toContain('sleep');
  // 保持任务可见，并带入旧格式摘要，验证历史投影也补上来源标签。
  f.ledger.db.prepare("UPDATE tickets SET status='waiting_user',outcome=NULL WHERE id=?").run(f.ticket.id);
  f.writer.toolSummary(JSON.stringify({ last_message: claim, denied_actions: [] }), 'legacy', 'legacy-claim');
  const fake = startInProcessFakeLLM();
  const router = new Yuan({ voiceModel: null, dataDir: f.d, config: testConfig(f.d, fake.baseUrl), ledger: f.ledger, writer: f.writer, workers: f.workers, env: { YUAN_TEST_KEY: 'fake' }, emit: () => {} });
  try {
    // 工人刚结束的汇报先由元说一轮（多一次模型调用）；还在等审批的那条没有结束的票，不叫醒。
    const spoken = state === 'pending' ? 0 : 1;
    if (spoken) fake.plan.push({ text: '工人说无法执行。' });
    fake.plan.push({ toolCalls: [{ name: 'get_task', arguments: { ticket_id: f.ticket.id } }] }, { text: '工人说无法执行（未核实）' });
    f.ledger.recordUser(f.writer.user('看一下工人结果')); router.kick(); await router.settled();
    expect(fake.requests).toHaveLength(2 + spoken);
    for (const request of fake.requests.slice(spoken)) {
      const wire = JSON.parse(request.body) as { messages: { content: string }[] };
      const data = wire.messages.map(m => m.content).join('\n');
      expect(data).toContain('worker_claim'); expect(data).toContain('工人自述，未核实');
      expect(data).not.toContain('"last_message"');
      expect(data).toContain('denied_actions');
    }
    // get_task 是只读查询：结果只回给本轮模型，不写 tool_summary，避免流水膨胀（m2-router 契约）。
    expect(JSON.parse(present(fake.requests[1 + spoken]).body).messages.map((m: { content: unknown }) => JSON.stringify(m.content)).join('\n')).toContain(claim);
    expect(readArchive(f.d, 'mac').some(e => e.type === 'tool_summary' && e.text.includes('"tool":"get_task"'))).toBe(false);
    const taskEvent = readArchive(f.d, 'mac').find(e => e.type === 'task_event' && e.event_id === inbound.id);
    expect(present(taskEvent).text).toContain('worker_claim');
  } finally { await router.close(); await fake.close(); }
});
it('134 AGENTS.md 只允许凭被拒记录断言拒绝，不得凭自述建议改权限', () => {
  const rules = readFileSync(new URL('../../../config.example/soul/AGENTS.md', import.meta.url), 'utf8');
  for (const text of ['被拒的动作，只说工具返回里有的', '工人的结论标明「工人说」']) expect(rules).toContain(text);
});
