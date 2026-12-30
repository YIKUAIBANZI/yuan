import { afterEach, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { insertConv } from '../src/conversations/store.ts';
import { Ledger } from '../src/ledger/db.ts';
import { AcpBrain } from '../src/agent/brain/acp.ts';
import { ClaudeCodeBrain } from '../src/agent/brain/claude.ts';
import { acceptInput } from '../src/agent/input.ts';
import { yuanFixture } from './agent-helpers.ts';
import type { BrainTurn, BrainTurnInput } from '../src/agent/brain/types.ts';
import type { YuanTool } from '../src/agent/types.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';

const notice = '大脑额度满了或暂时掉线了，消息我留着，接上就回。';
afterEach(() => vi.useRealTimers());

it.each(['quota-success', 'quota-assistant', 'quota-result', 'quota-unreplayed', 'network-success'])('Claude %s 不是回复：不流出原文，同一轮由备用大脑接手', async (scenario) => {
  const codex = new ScriptedBrain('codex', (i) => `接着答：${i.pending.map((m) => m.text).join('、')}`);
  const f = yuanFixture({ brains: { codex }, ackJudge: null });
  const claude = new ClaudeCodeBrain({ dataDir: f.dataDir, db: f.ledger.db, env: { PATH: process.env.PATH, HOME: f.dataDir },
    bin: [process.execPath, fileURLToPath(new URL('./fakes/fake-claude.mjs', import.meta.url)), `--scenario=${scenario}`, `--log-dir=${f.dataDir}`] });
  await f.yuan.close();
  const y = f.open({ brains: { claude, codex }, streamIdleTimeoutMs: 10_000 });
  y.chain.setPick('claude', { model: 'fake-model', effort: null }); y.chain.setChain(['claude', 'codex']);
  const user = acceptInput({ ...f, yuan: y }, { source: 'chat', via: 'telegram', text: '你现在的上下文是多少' });
  await y.settled();
  expect(f.replies()).toMatchObject([{ text: '接着答：你现在的上下文是多少', inbound_ids: [user.event_id], brain: 'codex' }]);
  expect(f.sends().map((s) => s.text)).toEqual(['接着答：你现在的上下文是多少']);
  const deltas = f.events.flatMap((e) => e.type === 'chat.delta' ? [e.data.text] : []).join('');
  expect(deltas).toBe('接着答：你现在的上下文是多少');
  expect(f.ledger.pending()).toHaveLength(0);
  expect(f.ledger.db.prepare('SELECT reason FROM brain_switches').get()).toEqual({ reason: scenario === 'network-success' ? 'other' : 'rate_limit' });
});

// Antigravity 那条路：一家按 ACP 连的 agent，不管问什么都把 said 逐字流出来；后面排着备用大脑。
async function antigravity(said: string) {
  const codex = new ScriptedBrain('codex', () => '接手答完');
  const f = yuanFixture({ brains: { codex }, ackJudge: null });
  const agy = new AcpBrain({ dataDir: f.dataDir, db: f.ledger.db, env: { PATH: process.env.PATH, HOME: f.dataDir },
    kind: { id: 'antigravity-acp', command: process.execPath, args: [fileURLToPath(new URL('./fakes/fake-acp-brain.mjs', import.meta.url)), `--say=${encodeURIComponent(said)}`], login: 'agy' } });
  await f.yuan.close();
  const y = f.open({ brains: { 'antigravity-acp': agy, codex }, streamIdleTimeoutMs: 10_000 });
  f.ledger.db.prepare("INSERT OR IGNORE INTO brain_order(brain, position) VALUES ('antigravity-acp', 99)").run();
  y.chain.setChain(['antigravity-acp', 'codex']);
  acceptInput({ ...f, yuan: y }, { source: 'chat', via: 'telegram', text: '今天有什么事' });
  await y.settled();
  const deltas = f.events.flatMap((e) => e.type === 'chat.delta' ? [e.data.text] : []).join('');
  return { f, deltas };
}

it.each([
  ['⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 98h12m4s.', 'rate_limit'],
  ['⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h12m5s.', 'rate_limit'],
  ['⚠ failed to construct executor: plan model not specified; you must specify a valid model', 'other'],
  ['Agent execution error: model unreachable: dial tcp: i/o timeout', 'other'],
])('Antigravity 的报错不是回答：主人看不到原文，换下一家答（%s）', async (notice, reason) => {
  const { f, deltas } = await antigravity(notice);
  expect(deltas).toBe('接手答完');
  expect(f.replies()).toMatchObject([{ text: '接手答完', brain: 'codex' }]);
  expect(f.sends().map((s) => s.text)).toEqual(['接手答完']);
  expect(f.ledger.db.prepare('SELECT reason FROM brain_switches').all()).toEqual([{ reason }]);
});

it.each(['⚠ 明天上午 10 点面试，别忘了带简历。', '⚠️ 证书还有 3 天到期。', '⚠ failed 的那次构建我看过了，是网络问题。'])('元自己以「⚠」开头的提醒完整送达（%s）', async (reminder) => {
  const { f, deltas } = await antigravity(reminder);
  expect(deltas).toBe(reminder);
  expect(f.replies()).toMatchObject([{ text: reminder }]);
  expect(f.sends().map((s) => s.text)).toEqual([reminder]);
  expect(f.ledger.db.prepare('SELECT reason FROM brain_switches').all()).toEqual([]);
});

function outage() {
  const claude = new ScriptedBrain('claude', (i) => i.pending.map((m) => m.text).join('、'));
  claude.mode = 'rate_limit';
  const f = yuanFixture({ brains: { claude }, ackJudge: null });
  f.yuan.chain.setChain(['claude']);
  return { f, claude };
}

it('连发三句只通知一次，消息不结账；换上备用大脑，无需新消息便按顺序合答', async () => {
  const { f, claude } = outage();
  const texts = ['你现在的上下文是多少', 'o i', '你明天会自己读gmail嘛'];
  const ids: string[] = [];
  for (const text of texts) { ids.push(f.say(text, 'telegram').event_id); await f.yuan.settled(); }
  expect(f.ledger.pending().map((p) => p.id)).toEqual(ids);
  expect(f.replies()).toHaveLength(0);
  expect(f.sends().map((s) => s.text)).toEqual([notice]);
  expect(f.ledger.db.prepare('SELECT * FROM replies').all()).toEqual([]);
  const codex = new ScriptedBrain('codex', (i) => i.pending.map((m) => m.text).join('、'));
  f.yuan.chain.brains.codex = codex;
  f.ledger.db.prepare("INSERT OR IGNORE INTO brain_order(brain, position) VALUES ('codex', 99)").run();
  f.yuan.chain.setChain(['codex', 'claude']);
  await f.yuan.settled();
  expect(codex.inputs).toHaveLength(1);
  expect(codex.inputs[0]?.pending.map((m) => m.id)).toEqual(ids);
  expect(f.replies()).toMatchObject([{ text: texts.join('、'), inbound_ids: ids }]);
  expect(f.ledger.pending()).toHaveLength(0);
  // 恢复后下一次中断应重新提醒一次。
  codex.mode = 'rate_limit'; claude.mode = 'rate_limit';
  f.say('又掉线', 'telegram'); await f.yuan.settled();
  expect(f.sends().filter((s) => s.text === notice)).toHaveLength(2);
});

it.each(['other', 'timeout', 'rate_limit'] as const)('%s 后原大脑自行恢复：后台重试，不靠探登录或用户重发', async (mode) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { f, claude } = outage(); claude.mode = mode;
  f.say('保留这句', 'telegram'); await f.yuan.settled();
  expect(f.sends().map((s) => s.text)).toEqual([notice]);
  claude.mode = 'ok';
  await vi.advanceTimersByTimeAsync(30_000); await f.yuan.settled();
  expect(f.replies()).toMatchObject([{ text: '保留这句' }]);
  expect(f.ledger.pending()).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(60_000); await f.yuan.settled();
  expect(f.replies()).toHaveLength(1);
  await f.yuan.close();
});

it('中断期间重开账本，等待通知不重发；重试中 core 再中断也不把积压标成已回', async () => {
  const { f, claude } = outage();
  const a = f.say('第一句', 'telegram'); await f.yuan.settled();
  const b = f.say('第二句', 'telegram'); await f.yuan.settled();
  await f.yuan.close();
  const disk = new Ledger(f.dataDir);
  const y = f.open({ ledger: disk, brains: { claude } });
  try {
    // 上次的自动重试还在 running 就崩溃：恢复不得生成「要重来就说重来」并吞掉来话。
    disk.db.prepare("UPDATE turns SET status='running' WHERE id=?").run(`turn-${a.event_id}`);
    await y.recoverInterrupted(); y.kick(); await y.settled();
    expect(disk.pending().map((p) => p.id)).toEqual([a.event_id, b.event_id]);
    expect(f.sends().map((s) => s.text)).toEqual([notice]);
    expect(f.replies()).toHaveLength(0);
    claude.mode = 'ok'; await y.chain.tick(); await y.settled();
    expect(f.replies()).toMatchObject([{ text: '第一句、第二句', inbound_ids: [a.event_id, b.event_id] }]);
    expect(disk.pending()).toHaveLength(0);
  } finally { await y.close(); disk.close(); }
});

class SendingBrain extends ScriptedBrain {
  readonly results: unknown[] = [];
  repetitions = 1;
  override startTurn(input: BrainTurnInput): BrainTurn {
    return { steer() {}, abort() {}, done: (async () => {
      const send = input.tools.find((t) => t.name === 'fake_send');
      if (!send) throw new Error('missing fake_send');
      const args = this.id === 'claude' ? { to: 'fake@example.test', body: '正文' } : { body: '正文', to: 'fake@example.test' };
      for (let n = 0; n < this.repetitions; n++) {
        try { this.results.push(await send.execute(`call-${this.id}-${this.inputs.length}-${n}`, args)); }
        catch { /* 模拟对外动作成功，回执丢失。 */ }
      }
      return super.startTurn(input).done;
    })() };
  }
}

function sender(uncertain = false) {
  let count = 0;
  const tool: YuanTool = { name: 'fake_send', label: '假发送', description: '只计数，不连外部服务',
    parameters: { type: 'object', properties: { to: { type: 'string' }, body: { type: 'string' } } },
    execute: async () => {
      count++;
      if (uncertain) throw new Error('发送后回执丢失');
      return { content: [{ type: 'text', text: '已发送 sent-1' }], details: { sent: 'sent-1' } };
    } };
  return { toolFactories: [() => [tool]], count: () => count };
}

it('失败前已发出的动作：同一轮切备用大脑、更换调用 id 和参数键顺序都不能重发', async () => {
  const claude = new SendingBrain('claude', () => '主脑'); claude.mode = 'rate_limit';
  const codex = new SendingBrain('codex', () => '备用答完');
  const send = sender();
  const f = yuanFixture({ brains: { claude, codex }, ...send, ackJudge: null });
  f.yuan.chain.setChain(['claude', 'codex']);
  f.say('发出后告诉我', 'telegram'); await f.yuan.settled();
  expect(send.count()).toBe(1);
  expect(codex.results).toEqual(claude.results);
  expect(codex.inputs[0]?.prompt.turn).toContain('已发送 sent-1');
  expect(codex.inputs[0]?.prompt.turn).toContain('已确认的动作不要重复执行');
  expect(f.replies()).toMatchObject([{ text: '备用答完' }]);
  f.say('新一轮再发一次', 'telegram'); await f.yuan.settled();
  expect(send.count()).toBe(2);
});

it.each([false, true])('工具记录随等待消息落盘；重开账本后不能重复发送，回执未知=%s', async (unknown) => {
  const send = sender(unknown);
  const claude = new SendingBrain('claude', () => '主脑'); claude.mode = 'rate_limit';
  const f = yuanFixture({ brains: { claude }, ...send, ackJudge: null });
  f.yuan.chain.setChain(['claude']);
  f.say('发送这封假邮件', 'telegram'); await f.yuan.settled();
  expect(send.count()).toBe(1);
  // 主人又说了话：拿到过回执的同样调用真的再执行；没拿到回执的仍不重发。没有新话的重开账本都不重发。
  const sends = unknown ? 1 : 2;
  f.say('也记一下结果', 'telegram'); await f.yuan.settled();
  expect(send.count()).toBe(sends);
  await f.yuan.close();
  const disk = new Ledger(f.dataDir);
  const codex = new SendingBrain('codex', () => '接上了');
  const y = f.open({ ledger: disk, brains: { codex }, ...send });
  try {
    y.chain.setChain(['codex']);
    await y.recoverInterrupted(); y.kick(); await y.settled();
    expect(send.count()).toBe(sends);
    if (unknown) {
      expect(JSON.stringify(codex.results)).toContain('可能已生效，不再重复执行');
      expect(codex.inputs[0]?.prompt.turn).toContain('结果未确认');
    } else expect(codex.results).toEqual([claude.results.at(-1)]);
    expect(f.replies()).toMatchObject([{ text: '接上了' }]);
    expect(disk.pending()).toHaveLength(0);
  } finally { await y.close(); disk.close(); }
});

it('跨日积压一起交给大脑：带各句原发送时间，后句可修改前句，明天以当时日期理解', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-12T15:59:00Z'));
  const { f, claude } = outage();
  const a = f.say('明天帮我读 Gmail', 'telegram'); await f.yuan.settled();
  vi.setSystemTime(new Date('2026-12-12T16:01:00Z'));
  const b = f.say('不用读了，只告诉我你能不能读', 'telegram'); await f.yuan.settled();
  vi.setSystemTime(new Date('2026-12-13T02:00:00Z'));
  claude.mode = 'ok'; await f.yuan.chain.tick(); await f.yuan.settled();
  const resumed = claude.inputs.at(-1);
  expect(resumed?.pending.map((m) => [m.id, m.at, m.text])).toEqual([
    [a.event_id, Date.parse(a.occurred_at), a.text], [b.event_id, Date.parse(b.occurred_at), b.text],
  ]);
  expect(resumed?.prompt.turn).toContain('2026-12-12 周六 23:59');
  expect(resumed?.prompt.turn).toContain('2026-12-13 周日 00:01');
  expect(resumed?.prompt.turn).toContain('以对应消息的原发送日期为准');
  expect(resumed?.prompt.turn).toContain('后面的话可能修改前面的意思');
  expect(resumed?.prompt.turn).toContain('必要时说明这是迟到的回复');
  expect(f.replies()).toHaveLength(1);
});

it('复用工具回执时，失败前附好的文件和打开对话的链接仍随最终回复交付', async () => {
  const claude = new SendingBrain('claude', () => '主脑'); claude.mode = 'rate_limit';
  const f = yuanFixture({ brains: { claude }, ackJudge: null });
  await f.yuan.close();
  const path = join(f.dataDir, 'result.txt'); writeFileSync(path, '成品');
  const side = insertConv(f.ledger.db, { kind: 'side', parent: 'main', title: '一起看', at: new Date().toISOString() });
  let executions = 0;
  const factories: NonNullable<Parameters<typeof f.open>[0]>['toolFactories'] = [(env) => [{
    name: 'fake_send', label: '假交付', description: '附文件和对话', parameters: { type: 'object', properties: {} },
    execute: async () => { executions++; env.attach(path); env.openedSide?.({ conv: side.id, title: side.title });
      return { content: [{ type: 'text', text: '已附好' }], details: {} }; },
  }]];
  const first = f.open({ brains: { claude }, toolFactories: factories }); first.chain.setChain(['claude']);
  acceptInput({ ...f, yuan: first }, { source: 'chat', via: 'telegram', text: '交付并开旁聊' }); await first.settled();
  await first.close();
  const codex = new ScriptedBrain('codex', () => '做好了，文件和对话在这里');
  // 接手者看过历史回执后不再调用这个工具，仍应交付已有产物。
  const again = f.open({ brains: { codex }, toolFactories: factories }); again.chain.setChain(['codex']);
  again.kick(); await again.settled();
  expect(executions).toBe(1);
  expect(f.replies()).toMatchObject([{ opened: { conv: side.id, title: side.title } }]);
  expect(f.sends().at(-1)?.files).toEqual([path]);
});

it('接手模型连续请求两次同一已执行动作，仍只复用回执，不额外发送', async () => {
  const send = sender();
  const claude = new SendingBrain('claude', () => '主脑'); claude.mode = 'rate_limit';
  const codex = new SendingBrain('codex', () => '备用'); codex.repetitions = 2;
  const f = yuanFixture({ brains: { claude, codex }, ...send, ackJudge: null });
  f.yuan.chain.setChain(['claude', 'codex']); f.say('发一次'); await f.yuan.settled();
  expect(send.count()).toBe(1);
  expect(codex.results).toEqual([claude.results[0], claude.results[0]]);
});

it.each(['detect', 'start', 'done'] as const)('大脑在 %s 阶段直接抛出掉线异常，同一批消息仍交给备用大脑', async (stage) => {
  class Disconnected extends ScriptedBrain {
    override async detect() { if (stage === 'detect') throw new Error('network disconnected'); return super.detect(); }
    override startTurn(input: BrainTurnInput): BrainTurn {
      if (stage === 'start') throw new Error('socket closed');
      if (stage === 'done') return { steer() {}, abort() {}, done: Promise.reject(new Error('connection lost')) };
      return super.startTurn(input);
    }
  }
  const claude = new Disconnected('claude', () => '主脑');
  const codex = new ScriptedBrain('codex', (i) => i.pending.map((m) => m.text).join('、'));
  const f = yuanFixture({ brains: { claude, codex }, ackJudge: null });
  f.yuan.chain.setChain(['claude', 'codex']);
  f.say('断线也别丢', 'telegram'); await f.yuan.settled();
  expect(f.replies()).toMatchObject([{ text: '断线也别丢', brain: 'codex' }]);
  expect(f.sends().map((s) => s.text)).toEqual(['断线也别丢']);
  expect(f.ledger.pending()).toHaveLength(0);
});
