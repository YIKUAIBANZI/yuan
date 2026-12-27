import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { AssistantMessage, CoreEvent, MessagesResponse } from '@yuan/shared';
import { Yuan } from '../src/agent/yuan.ts';
import { acceptInput } from '../src/agent/input.ts';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { readArchive } from '../src/memory/archive.ts';
import { createHttpApp, StreamHub } from '../src/http/server.ts';
import { yuanFixture } from './agent-helpers.ts';
import { createGate, startFakeLLM } from './fakes/fake-llm.ts';
import { boardClient, testConfig, waitFor } from './helpers.ts';

// 回答还在出的时候主人插话：看板按 splits 把回复拆成几个气泡。
type F = ReturnType<typeof yuanFixture>;
const recall = { name: 'recall', arguments: { query: '上周' } };
const deltaEvents = (events: CoreEvent[]) => events.flatMap((e) => (e.type === 'chat.delta' ? [e.data] : []));
const deltas = (f: F) => deltaEvents(f.events);
const lastReply = (f: F) => f.replies().at(-1) as AssistantMessage;
const textReplies = (f: F) => f.replies().filter((r) => r.reaction_to === undefined);

it('说一句、插话、再说一句：两句隔空行，切在第二句开头，带 before 的那片以空行开头', async () => {
  const f = yuanFixture(); const gate = createGate();
  f.fake.plan.push({ text: '第一句', toolCalls: [recall] }, { text: '第二句', gate }, { text: 'NO_REPLY' });
  f.say('问题');
  await waitFor(() => f.fake.requests.length === 2);
  const interject = f.say('好');
  gate.release(); await f.yuan.settled();
  const reply = textReplies(f)[0];
  expect(reply?.text).toBe('第一句\n\n第二句');
  expect(reply?.splits).toHaveLength(1);
  expect(reply?.splits?.[0]?.before).toBe(interject.event_id);
  expect(reply?.text.slice(reply.splits?.[0]?.at)).toBe('第二句');
  const marked = deltas(f).filter((d) => d.before !== undefined);
  expect(marked).toHaveLength(1);
  expect(marked[0]).toMatchObject({ before: interject.event_id });
  expect(marked[0]?.text.startsWith('\n\n')).toBe(true);
  expect(deltas(f).map((d) => d.text).join('')).toBe('第一句\n\n第二句');
});

it('出字中途插话：那句照常说完，切在后面那句开头，第一句完整', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-split-'));
  const fake = await startFakeLLM(); const config = testConfig(dataDir, fake.baseUrl);
  const ledger = new Ledger(dataDir);
  const writer = new MemoryWriter({ dataDir, deviceId: config.agent.device_id, timezone: 'Asia/Shanghai' });
  const events: CoreEvent[] = [];
  const yuan = new Yuan({ dataDir, config, ledger, writer, env: { YUAN_TEST_KEY: 'fake' }, emit: (e) => events.push(e), retryDelaysMs: [0, 0, 0], fillModel: async () => '{"ops":[]}' });
  try {
    const gate = createGate();
    fake.plan.push({ text: '第一句话说完', pauseAfterChars: 3, gate, toolCalls: [recall] }, { text: '第二句' }, { text: 'NO_REPLY' });
    acceptInput({ writer, ledger, yuan }, { source: 'chat', via: 'web', text: '问题' });
    await waitFor(() => deltaEvents(events).length > 0);
    const interject = acceptInput({ writer, ledger, yuan }, { source: 'chat', via: 'web', text: '好' });
    gate.release(); await yuan.settled();
    const reply = readArchive(dataDir, config.agent.device_id).findLast((e) => e.type === 'assistant_message') as AssistantMessage;
    expect(reply.text).toBe('第一句话说完\n\n第二句');
    expect(reply.splits).toEqual([{ at: '第一句话说完\n\n'.length, before: interject.event_id }]);
    expect(reply.text.slice(0, reply.splits?.[0]?.at).trim()).toBe('第一句话说完');
    expect(deltaEvents(events).filter((d) => d.before !== undefined)).toHaveLength(1);
    expect(deltaEvents(events).map((d) => d.text).join('')).toBe(reply.text);
  } finally {
    await yuan.close(); ledger.close(); await fake.close();
  }
});

it('还没出字就插话、再说一句：不切，没有 splits，没有 delta 带 before', async () => {
  const f = yuanFixture(); const gate = createGate();
  f.fake.plan.push({ text: '先答', gate }, { text: '补充' });
  f.say('问题');
  await waitFor(() => f.fake.requests.length === 1);
  f.say('补一句');
  gate.release(); await f.yuan.settled();
  expect(lastReply(f).text).toBe('先答\n\n补充');
  expect(lastReply(f)).not.toHaveProperty('splits');
  expect(deltas(f).some((d) => d.before !== undefined)).toBe(false);
});

it('说一句、插话、只回 👍：正文是第一句，末尾切在插话上；👍 另落一条点在插话上，不带 splits', async () => {
  const f = yuanFixture(); const gate = createGate();
  f.fake.plan.push({ text: '第一句', toolCalls: [recall] }, { gate, toolCalls: [recall] }, { text: '👍' });
  f.say('问题', 'telegram');
  await waitFor(() => f.fake.requests.length === 2);
  const interject = f.say('好', 'telegram');
  gate.release(); await f.yuan.settled();
  const [body, pin] = f.replies();
  expect(body?.text).toBe('第一句');
  expect(body?.splits).toEqual([{ at: body?.text.length, before: interject.event_id }]);
  expect(pin).toMatchObject({ text: '👍', reaction_to: interject.event_id });
  expect(pin).not.toHaveProperty('splits');
  expect(f.replies()).toHaveLength(2);
});

it('说一句、连插两句、再说一句：只有一个切点，before 是第一句插话', async () => {
  const f = yuanFixture(); const gate = createGate();
  f.fake.plan.push({ text: '第一句', toolCalls: [recall] }, { text: '第二句', gate }, { text: 'NO_REPLY' });
  f.say('问题');
  await waitFor(() => f.fake.requests.length === 2);
  const first = f.say('好'); f.say('还有');
  gate.release(); await f.yuan.settled();
  const reply = textReplies(f)[0];
  expect(reply?.text).toBe('第一句\n\n第二句');
  expect(reply?.splits).toEqual([{ at: '第一句\n\n'.length, before: first.event_id }]);
  expect(deltas(f).filter((d) => d.before !== undefined)).toHaveLength(1);
});

it('主人在场：说一句旁白、调工具、最后 NO_REPLY：旁白留下', async () => {
  const f = yuanFixture();
  f.fake.plan.push({ text: '我先翻翻。', toolCalls: [recall] }, { text: 'NO_REPLY' });
  f.say('帮我查下');
  await f.yuan.settled();
  expect(f.replies()).toHaveLength(1);
  expect(lastReply(f).text).toBe('我先翻翻。');
  expect(lastReply(f)).not.toHaveProperty('splits');
  expect(deltas(f).map((d) => d.text).join('')).toBe('我先翻翻。');
});

it('读回：GET /api/messages 里那条回复带着同样的 splits', async () => {
  const f = yuanFixture(); const gate = createGate();
  f.fake.plan.push({ text: '第一句', toolCalls: [recall] }, { text: '第二句', gate }, { text: 'NO_REPLY' });
  f.say('问题');
  await waitFor(() => f.fake.requests.length === 2);
  const interject = f.say('好');
  gate.release(); await f.yuan.settled();
  const app = createHttpApp({ dataDir: f.dataDir, config: f.config, ledger: f.ledger, writer: f.writer, yuan: f.yuan, hub: new StreamHub(), port: () => 8765 });
  const client = await boardClient(f.dataDir, 8765, (url, init) => app.request(url, init));
  const { messages } = await (await client('/api/messages')).json() as MessagesResponse;
  const msg = messages.find((m) => m.type === 'assistant_message');
  expect(msg?.type === 'assistant_message' && msg.splits).toEqual([{ at: '第一句\n\n'.length, before: interject.event_id }]);
  expect(msg?.text).toBe('第一句\n\n第二句');
});

