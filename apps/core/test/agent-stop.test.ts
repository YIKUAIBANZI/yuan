import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { MessagesResponse } from '@yuan/shared';
import type { VoiceModel } from '../src/agent/voice.ts';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { acceptInput } from '../src/agent/input.ts';
import { createCore } from '../src/start.ts';
import { createGate, startFakeLLM } from './fakes/fake-llm.ts';
import { createBash } from '../src/agent/hands/pi-files.ts';
import { yuanFixture } from './agent-helpers.ts';
import { boardClient, present, testConfig, waitFor, warmed } from './helpers.ts';

const recall = { name: 'recall', arguments: { query: '上周' } };

it('5 跑着时停：回执发往说停的那个渠道，turns 记 stopped', async () => {
  const f = yuanFixture(); const gate = createGate();
  f.fake.plan.push({ gate, text: '想很久' });
  const q = f.say('写首长诗', 'feishu');
  await waitFor(() => f.fake.requests.length === 1);
  expect(await f.yuan.stop('telegram')).toBe('stopped');
  expect(f.turns()).toEqual([{ id: `turn-${q.event_id}`, via: 'feishu', source: 'chat', status: 'stopped' }]);
  expect(f.sends()).toMatchObject([{ op: `send:turn-${q.event_id}`, via: 'telegram', text: '停了这一轮。' }]);
  expect(f.ends).toMatchObject([{ outcome: 'stopped', via: 'telegram', text: '停了这一轮。' }]);
  expect(f.ledger.pending()).toEqual([]);
});

it('5 空闲时停返回 idle，什么都不发', async () => {
  const f = yuanFixture();
  expect(await f.yuan.stop('web')).toBe('idle');
  expect(f.sends()).toEqual([]);
  expect(f.turns()).toEqual([]);
});

it('5 工具执行中停：1 秒内停下，步骤记失败', async () => {
  // 头一条命令要先加载 bash 工具，机器忙时要一秒，一辈子就一次；这里量的是停。
  await Promise.all([warmed(), createBash('.')]);
  const f = yuanFixture();
  f.fake.plan.push({ toolCalls: [{ name: 'bash', arguments: { command: 'sleep 30' } }] });
  const q = f.say('跑个长命令');
  await waitFor(() => f.ledger.db.prepare("SELECT 1 FROM agent_steps WHERE status='running'").get() !== undefined);
  const t0 = Date.now();
  expect(await f.yuan.stop('web')).toBe('stopped');
  expect(Date.now() - t0).toBeLessThan(1000);
  expect(f.ledger.db.prepare('SELECT tool,status FROM agent_steps WHERE turn_id=?').all(`turn-${q.event_id}`)).toEqual([{ tool: 'bash', status: 'failed' }]);
  expect(f.fake.requests).toHaveLength(1);
});

it('一轮收尾叫一次 turnOver，带那一轮的编号：说完了、被停掉都叫', async () => {
  const over: string[] = [];
  const f = yuanFixture({ turnOver: (id) => over.push(id) }); const gate = createGate();
  f.fake.plan.push({ text: '好' }, { gate, text: '想很久' });
  const a = f.say('在吗'); await f.yuan.settled();
  expect(over).toEqual([`turn-${a.event_id}`]);
  const b = f.say('写首长诗');
  await waitFor(() => f.fake.requests.length === 2);
  expect(over).toHaveLength(1);
  expect(await f.yuan.stop('web')).toBe('stopped');
  await f.yuan.settled();
  expect(over).toEqual([`turn-${a.event_id}`, `turn-${b.event_id}`]);
});

// 把断掉的那一轮改成很久以前开的。
const longAgo = (f: ReturnType<typeof yuanFixture>) => f.ledger.db.prepare("UPDATE turns SET started_at=? WHERE status='running'").run(new Date(Date.now() - 2 * 3600_000).toISOString());

it('6 H7：chat 轮被打断，重启后自己接着答，不用主人说重来', async () => {
  const f = yuanFixture(); const gate = createGate();
  f.fake.plan.push({ gate, text: '不会说完' });
  const q = f.say('帮我查一下明天北京的天气', 'telegram');
  await waitFor(() => f.fake.requests.length === 1);
  await f.yuan.close();
  f.fake.plan.push({ text: '明天晴' });
  const again = f.open();
  await again.recoverInterrupted(); again.kick(); await again.settled();
  expect(f.replies()).toMatchObject([{ text: '明天晴', inbound_ids: [q.event_id], channel: 'telegram' }]);
  expect(f.turns()).toMatchObject([{ id: `turn-${q.event_id}`, status: 'replied' }]);
  expect(f.ledger.pending()).toEqual([]);
});

it('6 H7：schedule 轮被打断，重启后自己重跑一次', async () => {
  const f = yuanFixture(); const gate = createGate();
  f.fake.plan.push({ gate, text: '不会说完' });
  f.tick('先做', '备好今晚的面试速查单');
  await waitFor(() => f.fake.requests.length === 1);
  await f.yuan.close();
  f.fake.plan.push({ text: '速查单派出去了' });
  const again = f.open();
  await again.recoverInterrupted(); again.kick(); await again.settled();
  expect(f.replies().map((r) => r.text)).toEqual(['速查单派出去了']);
  expect(f.ledger.pending()).toEqual([]);
});

it('6 H7：断了超过一小时的不重跑，说一次，带上是哪件', async () => {
  const f = yuanFixture(); const gate = createGate();
  f.fake.plan.push({ gate, text: '不会说完' });
  f.tick('早报', '整理今天的日程');
  await waitFor(() => f.fake.requests.length === 1);
  await f.yuan.close();
  longAgo(f);
  const again = f.open();
  await again.recoverInterrupted(); await again.recoverInterrupted();
  expect(f.replies()).toMatchObject([{ text: '上一轮被打断了，没做完：早报。要重来就说「重来」。', proactive: true }]);
  expect(f.turns()).toMatchObject([{ status: 'interrupted' }]);
  expect(f.fake.requests).toHaveLength(1);
});

it('6 H7：已经回复过的不再发；只有数据的轮不发', async () => {
  const f = yuanFixture();
  f.fake.plan.push({ text: '答过了' });
  const q = f.say('问');
  await f.yuan.settled();
  // 回复已发出、turns 还没收尾的崩溃窗口。
  f.ledger.db.prepare("UPDATE turns SET status='running' WHERE id=?").run(`turn-${q.event_id}`);
  f.ledger.db.prepare("INSERT INTO inbound (id,source,thread_id,ticket_id,body,created_at,turn_id) VALUES ('w-1','worker','thr-main','tkt-1','{}',?,'turn-w-1')").run(new Date().toISOString());
  f.ledger.db.prepare("INSERT INTO turns (id,via,source,status,started_at) VALUES ('turn-w-1','web','data','running',?)").run(new Date().toISOString());
  const again = f.open();
  await again.recoverInterrupted();
  expect(f.replies()).toHaveLength(1);
  expect(f.turns()).toMatchObject([{ status: 'replied' }, { id: 'turn-w-1', status: 'interrupted' }]);
  expect(f.ledger.pending()).toEqual([]);
});

// 「停了」那句话卡在模型那儿，直到放行或被收掉。
function slowVoice() {
  let release: (text: string) => void = () => {};
  const model: VoiceModel = (_system, _prompt, signal) => new Promise<string>((resolve) => { release = resolve; signal.addEventListener('abort', () => resolve('')); });
  return { model, release: (text: string) => release(text) };
}
const dones = (f: ReturnType<typeof yuanFixture>) => f.events.flatMap((e) => e.type === 'chat.done' ? [e.data] : []);

it('点停立刻收尾：不等那句话写好，账已结清；那句话随后只发一次', async () => {
  const voice = slowVoice();
  const f = yuanFixture({ voiceModel: voice.model }); const gate = createGate();
  f.fake.plan.push({ gate, text: '想很久' });
  const q = f.say('写首长诗', 'telegram');
  await waitFor(() => f.fake.requests.length === 1);
  expect(await f.yuan.stop('telegram')).toBe('stopped');
  expect(dones(f)).toEqual([{ turn_id: `turn-${q.event_id}`, event_id: null, text: '', ok: true, stopped: true }]);
  expect(f.turns()).toMatchObject([{ status: 'stopped' }]);
  expect(f.ledger.pending()).toEqual([]);
  expect(f.yuan.agentStatus().turn_id).toBeNull();
  expect(f.replies()).toEqual([]);
  voice.release('好，停下了。');
  await f.yuan.settled();
  expect(f.replies()).toMatchObject([{ text: '好，停下了。', inbound_ids: [q.event_id] }]);
  expect(f.sends()).toMatchObject([{ op: `send:turn-${q.event_id}`, via: 'telegram', text: '好，停下了。' }]);
  expect(dones(f).at(-1)).toMatchObject({ turn_id: `turn-${q.event_id}`, text: '好，停下了。', ok: true });
});

it('停完马上说下一句：「停了」排在新话前面，下一轮照常答，迟到的模型话不再发', async () => {
  const voice = slowVoice();
  const f = yuanFixture({ voiceModel: voice.model }); const gate = createGate();
  f.fake.plan.push({ gate, text: '想很久' }, { text: '在的' });
  f.say('写首长诗');
  await waitFor(() => f.fake.requests.length === 1);
  await f.yuan.stop('web');
  f.say('换个事，在吗');
  voice.release('迟到的话');
  await f.yuan.settled();
  expect(f.archive().flatMap((e) => e.type === 'user_message' || e.type === 'assistant_message' ? [e.text] : [])).toEqual(['写首长诗', '停了这一轮。', '换个事，在吗', '在的']);
  expect(f.turns()).toMatchObject([{ status: 'stopped' }, { status: 'replied' }]);
});

it('停了、那句话还没发就崩了：重启后停掉的话不重跑、不补发', async () => {
  const voice = slowVoice();
  const f = yuanFixture({ voiceModel: voice.model }); const gate = createGate();
  f.fake.plan.push({ gate, text: '想很久' });
  f.say('写首长诗');
  await waitFor(() => f.fake.requests.length === 1);
  await f.yuan.stop('web');
  const again = f.open();
  await again.recoverInterrupted(); again.kick(); await again.settled();
  expect(f.fake.requests).toHaveLength(1);
  expect(f.replies()).toEqual([]);
});

it('停了、那句话还在写时关 core：不卡住，发现成那句，重启不重复', async () => {
  const voice = slowVoice();
  const f = yuanFixture({ voiceModel: voice.model }); const gate = createGate();
  f.fake.plan.push({ gate, text: '想很久' });
  f.say('写首长诗', 'telegram');
  await waitFor(() => f.fake.requests.length === 1);
  await f.yuan.stop('telegram');
  await f.yuan.close();
  await f.open().recoverInterrupted();
  expect(f.replies()).toMatchObject([{ text: '停了这一轮。' }]);
  expect(f.sends()).toHaveLength(1);
});

it('12 步骤事件先于状态事件；空闲时报后台任务数', async () => {
  const f = yuanFixture();
  const tickets = new Tickets(f.ledger);
  const t = tickets.dispatch('seed', { title: '写周报', goal: '写周报', repo: f.dataDir, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  f.ledger.db.prepare("UPDATE assignments SET status='running' WHERE ticket_id=?").run(t.id);
  f.fake.plan.push({ toolCalls: [recall] }, { text: '好' });
  f.say('翻翻上周');
  await f.yuan.settled();
  const seq = f.events.filter((e) => e.type === 'agent.step' || e.type === 'agent.status' || e.type === 'chat.done')
    .map((e) => e.type === 'agent.step' ? `step:${e.data.status}` : e.type === 'agent.status' ? `status:${e.data.state}:${e.data.doing}` : 'done');
  expect(seq).toEqual(['status:think:在想', 'status:think:在想', 'step:running', 'status:work:正在查阅记忆', 'step:done', 'status:think:在想', 'done', 'status:work:后台 1 个任务在跑']);
  expect(f.yuan.agentStatus()).toEqual({ state: 'work', doing: '后台 1 个任务在跑', turn_id: null, tasks_running: 1 });
});

let core: Awaited<ReturnType<typeof createCore>> | undefined;
let fake: Awaited<ReturnType<typeof startFakeLLM>> | undefined;
afterEach(async () => { await core?.close(); core = undefined; await fake?.close(); fake = undefined; });

it('13 /api/messages 带步骤和文件卡；定时提示词不进对话', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-agent-http-'));
  fake = await startFakeLLM(); const config = testConfig(dataDir, fake.baseUrl);
  // 定时在 core 起来前落盘，起来时跑掉。
  const ledger = new Ledger(dataDir);
  acceptInput({ writer: new MemoryWriter({ dataDir, deviceId: config.agent.device_id, timezone: 'Asia/Shanghai' }), ledger, yuan: { kick: () => {} } },
    { source: 'schedule', scheduleName: '早报', text: '定时提示词：整理今天' });
  ledger.close();
  mkdirSync(join(dataDir, 'workspace'), { recursive: true });
  writeFileSync(join(dataDir, 'workspace/周报.md'), '# 周报\n');
  fake.plan.push({ text: '早上好' }, { text: '', toolCalls: [{ name: 'send_file', arguments: { path: '周报.md' } }] }, { text: '发你了' });
  core = await createCore({ dataDir, env: { YUAN_TEST_KEY: 'fake' }, port: 0, retryDelaysMs: [0, 0, 0], output: () => {} });
  const client = await boardClient(dataDir, core.port);
  const history = async () => (await client('/api/messages')).json() as Promise<MessagesResponse>;
  await waitFor(async () => (await history()).messages.some((m) => m.text === '早上好'));
  await client('/api/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '把周报发我' }) });
  await waitFor(async () => (await history()).messages.some((m) => m.text === '发你了'));
  const h = await history();
  expect(h.messages.map((m) => m.text)).toEqual(['早上好', '把周报发我', '发你了']);
  const last = h.messages.at(-1);
  const turnId = present(last?.type === 'assistant_message' ? last.turn_id : undefined);
  expect(present(h.steps)[turnId]).toMatchObject([{ tool: 'send_file', verb: '发文件', title: '周报.md', status: 'done' }]);
  expect(present(h.files)[turnId]).toMatchObject([{ name: '周报.md', size: 9, path: expect.stringContaining(join('workspace', '周报.md')) }]);
});
