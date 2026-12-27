// 系统回复：默认跟当前大脑模型的 medium 档走（没有 medium 取最低档），可在设置里切换或恢复默认；被打断、停一轮、非终态汇报、网关快捷回复均由模型自然说出口，调不通时退回兜底句。
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { BrainResponse, ChannelId } from '@yuan/shared';
import { lowestEffort, noticeEffort } from '../src/agent/brain/api-models.ts';
import { voiceReply } from '../src/agent/voice.ts';
import { BrainPermits } from '../src/agent/brain/permits.ts';
import { agentRegistry } from '../src/agent/brain/registry.ts';
import { zeroUsage, type BrainModel, type BrainOnce, type BrainProvider } from '../src/agent/brain/types.ts';
import { createGateway } from '../src/channels/gateway.ts';
import { ChannelManager } from '../src/channels/manager.ts';
import type { ChannelAdapter, ChannelSink, Incoming, OutPart, OutTarget } from '../src/channels/types.ts';
import { mountBrain } from '../src/http/brain.ts';
import { addApproval } from '../src/ledger/inbox.ts';
import { recordReport } from '../src/ledger/reports.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { ROLES } from '../src/metrics/calls.ts';
import type { ModelKeys } from '../src/secrets.ts';
import { yuanFixture } from './agent-helpers.ts';
import { createGate } from './fakes/fake-llm.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';
import { fakeKeychain, testLive, waitFor } from './helpers.ts';

function stubAdapter(id: ChannelId) {
  const sent: { to: OutTarget; part: OutPart }[] = [];
  const adapter: ChannelAdapter & { sink?: ChannelSink; sent: typeof sent } = {
    id, binding: 'code', sent,
    async start(sink) { adapter.sink = sink; sink.setState({ state: 'connected' }); },
    async stop() {},
    async send(to, part) { sent.push({ to, part }); },
  };
  return adapter;
}

function cliBrain(id: 'claude' | 'codex', models: BrainModel[], calls: BrainOnce[], reply: string | null) {
  const b: BrainProvider = new ScriptedBrain(id, () => reply ?? '');
  b.listModels = async () => models;
  b.once = async (o) => {
    calls.push(o);
    return reply === null ? null : { text: reply, usage: { ...zeroUsage(), input: 40, output: 12, totalTokens: 52 } };
  };
  return b;
}

function brainApi(f: ReturnType<typeof yuanFixture>, kc: ReturnType<typeof fakeKeychain>) {
  const app = new Hono();
  mountBrain(app, { chain: f.yuan.chain, models: f.yuan.models, permits: new BrainPermits(f.ledger, { onChange: () => {} }), ledger: f.ledger, live: testLive(f.config),
    security: { env: {}, runSecurity: kc.runSecurity }, registry: agentRegistry(async () => ({ agents: [] })), changed: () => {} });
  return async (path: string, method = 'GET', body?: unknown) => {
    const res = await app.request(path, { method, ...(body !== undefined && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    return { status: res.status, json: JSON.parse(await res.text()) as BrainResponse & { error?: string } };
  };
}

describe('系统回复模型选择与思考档', () => {
  it('lowestEffort 按思考强度挑最低档，空列表返回 null', () => {
    expect(lowestEffort(['low', 'medium', 'high', 'max'])).toBe('low');
    expect(lowestEffort(['high', 'minimal', 'low'])).toBe('minimal');
    expect(lowestEffort(['high', 'none', 'low'])).toBe('none');
    expect(lowestEffort(['high', 'off', 'low'])).toBe('off');
    expect(lowestEffort(['custom-a', 'custom-b'])).toBe('custom-a');
    expect(lowestEffort([])).toBeNull();
  });

  it('默认跟随当前大脑模型的最低思考；切大脑跟着变；在设置里指定和恢复默认都生效', async () => {
    const kc = fakeKeychain();
    const store = new Map<string, string>();
    const modelKeys: ModelKeys = { get: async (id) => store.get(id), set: async (id, key) => { store.set(id, key); }, delete: async (id) => { store.delete(id); } };
    const claudeCalls: BrainOnce[] = [];
    const codexCalls: BrainOnce[] = [];
    const claude = cliBrain('claude', [
      { id: 'claude-opus-4-6', label: 'Opus 4.6', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high' },
      { id: 'claude-haiku-4-5', label: 'Haiku 4.5', efforts: ['low', 'medium'], defaultEffort: 'medium' },
    ], claudeCalls, '刚才断了一下，晚间收尾没说完，要我接着整理吗？');
    const codex = cliBrain('codex', [
      { id: 'gpt-5.4', label: 'GPT 5.4', efforts: ['minimal', 'low', 'medium', 'high'], defaultEffort: 'high' },
    ], codexCalls, '好的，停下了。');

    const f = yuanFixture({ brains: { claude, codex }, runSecurity: kc.runSecurity, modelKeys, voiceModel: undefined });
    f.ledger.db.prepare("DELETE FROM brain_order").run();
    f.ledger.db.prepare("INSERT INTO brain_order(brain, position) VALUES ('claude', 0), ('codex', 1), ('deepseek', 2)").run();
    f.yuan.chain.setChain(['claude', 'codex', 'deepseek']);
    f.yuan.chain.setBrainPick('claude', { model: 'claude-opus-4-6', effort: 'high' });

    const call = brainApi(f, kc);
    const snap1 = (await call('/api/brain')).json.background.notice;
    expect(snap1.custom).toBe(false);
    expect(snap1.value).toBe('claude');
    expect(snap1.pick).toEqual({ model: 'claude-opus-4-6', effort: 'medium' });

    // 主大脑切到 codex，默认系统回复自动跟到 codex 的 medium 档。
    await call('/api/brain/chain', 'PUT', { chain: ['codex', 'claude', 'deepseek'] });
    const snap2 = (await call('/api/brain')).json.background.notice;
    expect(snap2.custom).toBe(false);
    expect(snap2.value).toBe('codex');
    expect(snap2.pick).toEqual({ model: 'gpt-5.4', effort: 'medium' });

    // 在设置里显式选 Claude 的 Haiku + medium。
    const picked = await call('/api/brain/notice', 'PUT', { id: 'claude', model: 'claude-haiku-4-5', effort: 'medium' });
    expect(picked.status).toBe(200);
    expect(picked.json.background.notice).toMatchObject({ custom: true, value: 'claude', pick: { model: 'claude-haiku-4-5', effort: 'medium' } });

    // 显式只切提供方（不带型号）：回到这家默认型号的 medium 档。
    const switched = await call('/api/brain/notice', 'PUT', { id: 'claude' });
    expect(switched.status).toBe(200);
    expect(switched.json.background.notice).toMatchObject({ custom: true, value: 'claude', pick: { model: 'claude-opus-4-6', effort: 'medium' } });

    // 恢复默认：重新跟当前大脑（codex）的 medium 档。
    const reset = await call('/api/brain/notice', 'PUT', { id: null });
    expect(reset.status).toBe(200);
    expect(reset.json.background.notice).toMatchObject({ custom: false, value: 'codex', pick: { model: 'gpt-5.4', effort: 'medium' } });
  });
});

describe('系统回复改为模型生成', () => {
  it('断了太久、不再重跑的那句说明，走当前模型 medium 档生成自然回复并记入用量', async () => {
    const calls: BrainOnce[] = [];
    const claude = cliBrain('claude', [
      { id: 'claude-opus-4-6', label: 'Opus 4.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
    ], calls, '刚才晚间收尾看到一半断了，要我重新给你理一遍今天的事吗？');
    const f = yuanFixture({ brains: { claude }, voiceModel: undefined });
    f.ledger.db.prepare('DELETE FROM brain_order').run();
    f.ledger.db.prepare("INSERT INTO brain_order(brain, position) VALUES ('claude', 0), ('deepseek', 1)").run();
    f.yuan.chain.setChain(['claude', 'deepseek']);
    f.yuan.chain.setBrainPick('claude', { model: 'claude-opus-4-6', effort: 'high' });

    // 构造一个两小时前正在跑的「晚间收尾」被打断。
    const now = new Date(Date.now() - 2 * 3600_000).toISOString();
    f.ledger.db.prepare("INSERT INTO turns (id,via,source,status,started_at) VALUES ('turn-sch-1','web','schedule','running',?)").run(now);
    f.ledger.db.prepare("INSERT INTO inbound (id,source,via,thread_id,body,schedule_name,created_at,processed,turn_id) VALUES ('sch-1','schedule','schedule:晚间收尾','thr-main','晚间收尾提示词','晚间收尾',?,0,'turn-sch-1')").run(now);

    await f.yuan.recoverInterrupted();

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ model: 'claude-opus-4-6', effort: 'medium' });
    expect(calls[0]?.prompt).toContain('晚间收尾');
    expect(f.replies().at(-1)).toMatchObject({ text: '刚才晚间收尾看到一半断了，要我重新给你理一遍今天的事吗？', proactive: true });
    const usage = f.ledger.db.prepare('SELECT role,provider,model FROM model_calls WHERE role=?').all(ROLES.notice);
    expect(usage).toEqual([{ role: 'notice', provider: 'claude', model: 'claude-opus-4-6' }]);
  });

  it('手动停一轮、非终态汇报和网关快捷命令走系统回复模型；漏短码或模型失败自动退回兜底句', async () => {
    const calls: BrainOnce[] = [];
    const claude = cliBrain('claude', [
      { id: 'claude-opus-4-6', label: 'Opus 4.6', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
    ], calls, '好，这边先停下了。');
    const f = yuanFixture({ brains: { claude }, voiceModel: undefined });
    f.ledger.db.prepare('DELETE FROM brain_order').run();
    f.ledger.db.prepare("INSERT INTO brain_order(brain, position) VALUES ('deepseek', 0)").run();
    f.yuan.chain.setChain(['deepseek']);

    // 1. 手动停一轮：走 deepseek（当前大脑）生成自然回复。
    const gate = createGate();
    f.fake.plan.push({ gate, text: '想很久' }, { text: '好嘞，刚那件事我先停掉了。' });
    f.say('写首长诗', 'telegram');
    await waitFor(() => f.fake.requests.length === 1);
    expect(await f.yuan.stop('telegram')).toBe('stopped');
    await f.yuan.settled();
    expect(f.sends().at(-1)?.text).toBe('好嘞，刚那件事我先停掉了。');

    // 2. 非终态（卡住）汇报：用系统回复模型转述。
    const t = new Tickets(f.ledger).dispatch('seed', { title: '修登录', goal: '修登录', repo: f.dataDir, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
    f.ledger.db.prepare("UPDATE tickets SET status='waiting_user' WHERE id=?").run(t.id);
    recordReport(f.ledger, 'blocked:1', t.id, 'blocked');
    f.fake.plan.push({ text: '「修登录」那边卡住了，需要你看一下。' });
    f.yuan.report(Date.now());
    await f.yuan.settled();
    expect(f.replies().at(-1)?.text).toBe('「修登录」那边卡住了，需要你看一下。');

    // 3. 网关「批」指令：模型保留短码时用模型回复；模型漏掉短码时安全退回兜底句。
    const tg = stubAdapter('telegram');
    const manager = new ChannelManager({ ledger: f.ledger, dataDir: f.dataDir, factories: [() => tg], emit: () => {}, log: () => undefined });
    const receive = createGateway({ ledger: f.ledger, writer: f.writer, yuan: f.yuan, emit: () => {}, manager, onDecided: () => {} });
    manager.start(receive);
    manager.bind('telegram', { id: 'owner', label: 'owner', chatId: 'chat-1' });
    addApproval(f.ledger, t.id, 'steer_action', { text: 'git push', categories: ['push'] });
    const ask = f.sends().find((s) => s.op.startsWith('approval-ask:'));
    const code = /回「批 ([A-Z]\d)」/.exec(ask?.text ?? '')?.[1] ?? '';
    expect(code).toMatch(/^[A-Z]\d$/);

    // 模型回复漏掉短码 → 退回兜底句，避免丢编号。
    f.fake.plan.push({ text: '搞定了，已经放行在推了。' });
    const msg = (text: string): Incoming => ({ channel: 'telegram', platformMsgId: `m-${Math.random()}`, sender: 'owner', senderLabel: 'owner', chatId: 'chat-1', text, files: [] });
    await receive(msg(`批 ${code}`));
    expect(f.sends().at(-1)?.text).toBe(`${code} 批了，在推。`);

    // 再发一次同码，模型保留了短码 → 直接用模型回复。
    f.fake.plan.push({ text: `${code} 刚才已经批过啦，不用再点了。` });
    await receive(msg(`批 ${code}`));
    expect(f.sends().at(-1)?.text).toBe(`${code} 刚才已经批过啦，不用再点了。`);

    // 空闲时「停」：模型回复正常生效。
    f.fake.plan.push({ text: '我现在没在忙什么呢，随时找我。' });
    await receive(msg('停'));
    expect(f.sends().at(-1)?.text).toBe('我现在没在忙什么呢，随时找我。');
  });
});

describe('系统回复的出口', () => {
  it('没有 medium 档才退到最低档', () => {
    expect(noticeEffort(['low', 'medium', 'high'])).toBe('medium');
    expect(noticeEffort(['minimal', 'low', 'high'])).toBe('minimal');
    expect(noticeEffort([])).toBeNull();
  });

  it('模型把框架标签吐进正文时整句不用，退回兜底句；提示里本来有的标签照常放行；系统提示带当地时间', async () => {
    const f = yuanFixture({ voiceModel: null });
    let reply = '';
    const systems: string[] = [];
    const env = { dataDir: f.dataDir, config: f.config, ledger: f.ledger, chain: f.yuan.chain, models: f.yuan.models, env: {},
      override: async (system: string) => { systems.push(system); return reply; } };
    const o = { prompt: '后台任务有新情况：「写方案」卡住了', fallback: '「写方案」卡住了，等你处理' };

    reply = '洵<reasoning_effort>5</reasoning_effort>\n\nBanz，「写方案」卡住了，在等你回个问题。';
    expect(await voiceReply(env, o)).toBe(o.fallback);
    reply = '晚上好。\n\n<response>Banz，「写方案」还在写，好了跟你说。</response>';
    expect(await voiceReply(env, o)).toBe(o.fallback);
    reply = 'Banz，「写方案」卡住了，在等你回个问题。';
    expect(await voiceReply(env, o)).toBe(reply);
    reply = '<report> 里说「写方案」卡住了。';
    expect(await voiceReply(env, { ...o, prompt: `${o.prompt}\n<report>原文</report>` })).toBe(reply);

    expect(systems[0]).toMatch(/现在是 \d{4}-\d{2}-\d{2} .+ \d{2}:\d{2}（/);
  });
});
