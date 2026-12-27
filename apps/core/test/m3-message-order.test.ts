import { expect, it, vi } from 'vitest';
import type { MessagesResponse, ThreadsResponse } from '@yuan/shared';
import { fixture } from './m3-fixture.ts';
import { createGate } from './fakes/fake-llm.ts';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';
import { testConfig } from './helpers.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { assemble } from '../src/agent/view.ts';
import { readArchive } from '../src/memory/archive.ts';
import { createHttpApp } from '../src/http/server.ts';

it.each(['kick', 'report'] as const)('第120条：%s 入站的停止汇报排在用户消息和当前回复之后，API与下一轮history一致', async entry => {
  const f = fixture();
  const fake = startInProcessFakeLLM();
  const gate = createGate();
  const config = testConfig(f.d, fake.baseUrl);
  const router = new Yuan({ voiceModel: null, dataDir: f.d, config, ledger: f.ledger, writer: f.writer, workers: f.workers,
    env: { YUAN_TEST_KEY: 'fake' }, emit: e => f.hub.publish(e), retryDelaysMs: [0, 0, 0] });
  const app = createHttpApp({ dataDir: f.d, config, ledger: f.ledger, writer: f.writer, yuan: router, hub: f.hub, port: () => 8765 });
  const cookie = await f.pair();
  const req = (method: string, text?: string) => app.request('http://yuan.localhost:8765/api/messages', {
    method, headers: { Host: 'yuan.localhost:8765', Origin: 'http://yuan.localhost:8765', Cookie: cookie, 'content-type': 'application/json' },
    ...(text !== undefined && { body: JSON.stringify({ text }) }),
  });
  try {
    await f.execute('start_assignment');
    await vi.waitFor(() => expect(f.latest().status).toBe('running'));
    // 开工事实与本次停止无关；只观察用户先到、停止随后确认的竞争。
    f.ledger.db.prepare('UPDATE report_facts SET reported_at=?').run(Date.now());
    fake.plan.push({ text: '', toolCalls: [{ name: 'cancel_task', arguments: { ticket_id: f.ticket.id } }] },
      { text: '停止请求已记录', gate }, { text: '下一轮回复' });
    expect((await req('POST', '先停')).status).toBe(202);
    await vi.waitFor(() => expect(fake.requests).toHaveLength(2));
    expect(f.latest().status).toBe('stop_requested');
    await f.execute('send_cancel');
    expect(f.latest().status).toBe('stopped');
    if (entry === 'kick') router.kick(); else router.report(Date.now());
    expect.soft(readArchive(f.d, 'mac').filter(e => e.type === 'assistant_message')).toHaveLength(0);
    expect.soft(f.ledger.pending().some(p => p.source === 'report')).toBe(true);
    gate.release();
    await router.settled();

    const snapshot = await (await req('GET')).json() as MessagesResponse;
    const report = '1 个任务：task 已确认停止。';
    expect.soft(snapshot.messages.filter(e => e.text === '先停' || e.text === report).map(e => e.text), 'API 到达顺序').toEqual(['先停', report]);
    const next = f.writer.user('继续聊');
    f.ledger.recordUser(next);
    const context = assemble({ stable: '', memory: { index: '', profile: '', preferences: '', taste: '' }, summary: null, events: readArchive(f.d, 'mac'), pendingIds: [next.event_id], tasks: [], scene: '', waits: null, now: Date.now() });
    expect.soft(context.history.filter(e => e.text === '先停' || e.text === report).map(e => e.text), '下一轮历史顺序').toEqual(['先停', report]);
    const replies = readArchive(f.d, 'mac').filter(e => e.type === 'assistant_message');
    expect.soft(replies.map(e => e.text), '汇报 device_seq 必须在当前回复之后').toEqual(['停止请求已记录', report]);
    router.kick(); await router.settled();
    const wire = JSON.parse(fake.requests.at(-1)?.body ?? '{}') as { messages: { content: string }[] };
    expect.soft(wire.messages.filter(e => e.content === '先停' || e.content === report).map(e => e.content), '下一轮保留用户顺序，旧合报由一行终态摘要替代').toEqual(['先停']);
    expect.soft(wire.messages.at(-1)?.content).toContain('task：已确认停止');
  } finally { gate.release(); await router.close(); await fake.close(); }
});

it('第120条：线索目录用到达顺序确定最近活动，同秒消息不受上下文配对重排影响', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-07T00:00:00+08:00'));
  const f = fixture();
  try {
    await f.auth();
    const first = f.writer.user('线索甲', 'thr-a'); f.ledger.recordUser(first);
    f.ledger.recordUser(f.writer.user('线索乙', 'thr-b'));
    f.ledger.publish(f.writer.assistant('线索甲的回复', 'turn-a', [first.event_id], 'thr-a'));
    const snapshot = await (await f.req('/api/threads')).json() as ThreadsResponse;
    expect(snapshot.threads.filter(t => ['thr-a', 'thr-b'].includes(t.id)).map(t => t.id)).toEqual(['thr-a', 'thr-b']);
    expect(snapshot.threads.find(t => t.id === 'thr-a')?.first_event_id).toBe(first.event_id);
  } finally { vi.useRealTimers(); }
});

it('第120条：当前回复落盘失败后，已入站的汇报仍经pump发布且不重试失败回合', async () => {
  const f = fixture();
  const fake = startInProcessFakeLLM();
  const gate = createGate();
  fake.plan.push({ text: '当前回复', gate });
  const router = new Yuan({ voiceModel: null, dataDir: f.d, config: testConfig(f.d, fake.baseUrl), ledger: f.ledger, writer: f.writer,
    env: { YUAN_TEST_KEY: 'fake' }, emit: e => f.hub.publish(e) });
  const save = vi.spyOn(f.writer, 'assistant').mockImplementationOnce(() => { throw new Error('回复落盘失败'); });
  try {
    f.ledger.recordUser(f.writer.user('聊天'));
    router.kick(); await vi.waitFor(() => expect(fake.requests).toHaveLength(1));
    f.tickets.event(f.latest().id, 'unknown', {});
    router.report(Date.now());
    gate.release(); await router.settled();
    expect(readArchive(f.d, 'mac').filter(e => e.type === 'assistant_message').map(e => e.text)).toEqual(['1 个任务：task 等待开工。']);
    expect(f.ledger.pending().map(p => p.source)).toEqual(['chat']);
    expect(router.status).toBe('failed');
    expect(fake.requests).toHaveLength(1);
  } finally { gate.release(); await router.close(); save.mockRestore(); await fake.close(); }
});

it('第120条：API最近N条和线索历史按device_seq切片，消费标记读取完整归档', async () => {
  const f = fixture();
  await f.auth();
  const users = ['用户一', '用户二', '用户三'].map(text => {
    const event = f.writer.user(text); f.ledger.recordUser(event); return event;
  });
  const first = users[0];
  expect(first).toBeDefined();
  if (!first) throw new Error('缺少第一条消息');
  // 模拟回复流水已落盘、账本publish尚未提交的崩溃窗口。
  f.writer.assistant('答一', 'turn-first', [first.event_id]);
  const pending = await (await f.req('/api/messages?limit=3')).json() as MessagesResponse;
  expect(pending.messages.map(e => e.text)).toEqual(['用户二', '用户三', '答一']);
  expect(pending.pending).toEqual(users.slice(1).map(e => e.event_id));
  const rest = users.slice(1).map(e => e.event_id);
  f.ledger.publish(f.writer.assistant('答二', 'turn-rest', rest));
  const recent = await (await f.req('/api/messages?limit=3')).json() as MessagesResponse;
  expect(recent.messages.map(e => e.text)).toEqual(['用户三', '答一', '答二']);
  expect(recent.pending).toEqual([]);
  const thread = await (await f.req('/api/messages?thread_id=thr-main')).json() as MessagesResponse;
  expect(thread.messages.map(e => e.text)).toEqual(['用户一', '用户二', '用户三', '答一', '答二']);
});
