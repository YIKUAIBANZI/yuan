import { expect, it } from 'vitest';
import { fixture } from './m3-fixture.ts';
import { present, testConfig, waitFor } from './helpers.ts';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { readArchive } from '../src/memory/archive.ts';

async function routerSteer(originals: string[], text: string, inspect: (f: ReturnType<typeof fixture>) => Promise<void>) {
  const f = fixture();
  const fake = startInProcessFakeLLM();
  const router = new Yuan({ dataDir: f.d, config: testConfig(f.d, fake.baseUrl), ledger: f.ledger, writer: f.writer, workers: f.workers, env: { YUAN_TEST_KEY: 'fake' }, emit: () => {} });
  try {
    await f.execute('start_assignment');
    await waitFor(() => f.latest().status === 'running');
    // 旧任务内容确实存在历史里；core 只能从本 batch 的 user_message 取原话。
    f.writer.user('旧任务写 tests/rename.test.txt，内容 add_basic。');
    for (const original of originals) f.ledger.recordUser(f.writer.user(original));
    fake.plan.push({ toolCalls: [{ name: 'steer_task', arguments: { text } }] }, { text: '补充已记下' });
    router.kick(); await router.settled();
    expect(fake.requests).toHaveLength(2);
    await inspect(f);
  } finally { await router.close(); await fake.close(); }
}

it('135 工人先收到 Banz 原话，旧任务转述仅作参考；看板原话、原始详情保留 Router 理解', async () => {
  const original = '测试名改成 add_renamed';
  const text = '测试名改成 add_renamed，写 tests/rename.test.txt，内容 add_basic。';
  await routerSteer([original], text, async f => {
    expect(f.ledger.db.prepare('SELECT * FROM steers').get()).toMatchObject({ text: original, router_text: text, source: 'router' });
    expect(f.tickets.view(f.ticket.id)?.steers[0]).toMatchObject({ text: original, router_text: text });
    const summary = readArchive(f.d, 'mac').find(e => e.type === 'tool_summary' && e.text.includes('steer_task'));
    expect(JSON.parse(present(summary).text)).toMatchObject({ text: original, router_text: text });
    await f.execute('send_steer'); await f.execute('resume');
    await waitFor(() => f.rows().filter(r => r.method === 'session/prompt').length === 2);
    const params = present(f.rows().filter(r => r.method === 'session/prompt').at(-1)).params as { prompt: { text: string }[] };
    const prompt = params.prompt.map(p => p.text).join('');
    expect(prompt.split('<yuan_data kind="owner_steer">\n')[1]?.startsWith(`主人原话：${original}\n元的理解（仅供参考，以原话为准）：${text}`)).toBe(true);
  });
});
it.each([
  ['测试名改成 add_renamed', '测试名改成 add_renamed，顺便 push'],
  ['测试名改成 add_renamed，顺便 push', '测试名改成 add_renamed'],
])('135 原话或 Router 理解里提到 push 也照常转交，不建审批：%s / %s', async (original, text) => {
  await routerSteer([original], text, async f => {
    expect(f.ledger.db.prepare('SELECT text,status FROM steers').get()).toMatchObject({ text: original, status: 'recorded' });
    expect(f.effects().filter(e => e.kind === 'send_steer')).toHaveLength(1);
    expect(f.ledger.db.prepare('SELECT status FROM approvals').all()).toEqual([]);
  });
});
it('135 同批多条取最后一条原话；Router 相同文字不重复附加理解', async () => {
  const original = '最后改成 add_renamed';
  await routerSteer(['先改成 add_first', original], original, async f => {
    expect(f.ledger.db.prepare('SELECT text FROM steers').get()).toEqual({ text: original });
    await f.execute('send_steer'); await f.execute('resume');
    await waitFor(() => f.rows().filter(r => r.method === 'session/prompt').length === 2);
    const prompt = JSON.stringify(f.rows().filter(r => r.method === 'session/prompt').at(-1));
    expect(prompt).toContain(original);
    expect(prompt).not.toContain('元的理解');
    expect(prompt).not.toContain('add_first');
  });
});
