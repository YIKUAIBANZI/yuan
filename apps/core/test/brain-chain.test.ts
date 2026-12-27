import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { expect, it } from 'vitest';
import { FRONT_RULES, readSoul, stablePrompt } from '../src/agent/prompt.ts';
import type { BrainTurnInput } from '../src/agent/brain/types.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';
import { yuanFixture } from './agent-helpers.ts';
import { acceptInput } from '../src/agent/input.ts';

const required = <T>(value: T | null | undefined): T => { assert(value !== undefined && value !== null); return value; };
// 每家都按它拿到的上下文作答：把看到的 Banz 最后三句报出来，换了大脑也得答对。
const lastThree = (input: BrainTurnInput) => [...input.history, ...input.pending].filter((m) => m.role === 'user').slice(-4, -1).map((m) => m.text).join('、');

function setup() {
  const claude = new ScriptedBrain('claude', (i) => `claude：${lastThree(i)}`);
  const codex = new ScriptedBrain('codex', (i) => `codex：${lastThree(i)}`);
  const f = yuanFixture({ brains: { claude, codex } });
  f.yuan.chain.setPick('claude', { model: 'opus', effort: 'high' });
  f.yuan.chain.setChain(['claude', 'codex', 'deepseek']);
  const switches = () => f.ledger.db.prepare('SELECT channel, from_brain, to_brain, reason FROM brain_switches ORDER BY id').all();
  const brainOf = (turn: string) => (f.ledger.db.prepare('SELECT brain FROM turns WHERE id=?').get(turn) as { brain: string | null }).brain;
  return { f, claude, codex, switches, brainOf };
}

it('默认 DeepSeek 排第一：只走 DeepSeek，CLI 一次都不起', async () => {
  const claude = new ScriptedBrain('claude', () => 'x');
  const f = yuanFixture({ brains: { claude } });
  f.fake.plan.push({ text: '好' });
  f.say('在吗'); await f.yuan.settled();
  expect(claude.inputs).toHaveLength(0);
  expect(f.replies().at(-1)).toMatchObject({ text: '好' });
  expect(f.replies().at(-1)).not.toHaveProperty('brain');
});

it('排第一的大脑带着这家记下的模型和档位；首选回的话不带小标', async () => {
  const { f, claude, brainOf } = setup();
  const a = f.say('一'); await f.yuan.settled();
  expect(claude.inputs[0]).toMatchObject({ model: 'opus', effort: 'high', channel: 'web' });
  expect(f.replies().at(-1)).not.toHaveProperty('brain');
  expect(brainOf(`turn-${a.event_id}`)).toBe('claude');
});

it('Claude 限流 → Codex 10 秒内接上，切换记账本，回复带小标，最后三句答对', async () => {
  const { f, claude, codex, switches, brainOf } = setup();
  for (const t of ['一', '二', '三']) { f.say(t); await f.yuan.settled(); }
  claude.mode = 'rate_limit';
  const started = Date.now();
  const q = f.say('我刚才最后三句说了什么'); await f.yuan.settled();
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(f.replies().at(-1)).toMatchObject({ text: 'codex：一、二、三', brain: 'codex' });
  expect(brainOf(`turn-${q.event_id}`)).toBe('codex');
  expect(switches()).toEqual([{ channel: 'web', from_brain: 'claude', to_brain: 'codex', reason: 'rate_limit' }]);
  // 倒下的 Claude 下一轮直接跳过，不再白试一次。
  f.say('四'); await f.yuan.settled();
  expect(claude.inputs).toHaveLength(4);
  expect(codex.inputs).toHaveLength(2);
});

it('Codex 也倒了 → DeepSeek 接上', async () => {
  const { f, claude, codex, switches } = setup();
  claude.mode = 'rate_limit'; codex.mode = 'auth';
  f.fake.plan.push({ text: 'deepseek 在' });
  f.say('在吗'); await f.yuan.settled();
  expect(f.replies().at(-1)).toMatchObject({ text: 'deepseek 在', brain: 'deepseek' });
  expect(switches()).toEqual([
    { channel: 'web', from_brain: 'claude', to_brain: 'codex', reason: 'rate_limit' },
    { channel: 'web', from_brain: 'codex', to_brain: 'deepseek', reason: 'auth' },
  ]);
});

it('首选恢复：探活后切回 Claude，记一笔 recovered，降级期间的话它也看得到', async () => {
  const { f, claude, switches } = setup();
  f.say('一'); await f.yuan.settled();
  claude.mode = 'rate_limit';
  f.say('二'); await f.yuan.settled();
  f.say('三'); await f.yuan.settled();
  claude.mode = 'ok';
  await f.yuan.chain.tick();
  f.say('我刚才最后三句说了什么'); await f.yuan.settled();
  expect(f.replies().at(-1)).toMatchObject({ text: 'claude：一、二、三' });
  expect(f.replies().at(-1)).not.toHaveProperty('brain');
  const seen = JSON.stringify(claude.inputs.at(-1)?.history);
  expect(seen).toContain('codex：');
  expect(switches().at(-1)).toEqual({ channel: 'web', from_brain: 'codex', to_brain: 'claude', reason: 'recovered' });
});

it('CLI 超时直接换下一家，不记倒下：下一轮还先问首选', async () => {
  const { f, claude, codex, switches } = setup();
  claude.mode = 'timeout';
  f.say('在吗'); await f.yuan.settled();
  expect(claude.inputs).toHaveLength(1);
  expect(codex.inputs).toHaveLength(1);
  expect(switches()).toEqual([{ channel: 'web', from_brain: 'claude', to_brain: 'codex', reason: 'timeout' }]);
  expect(f.yuan.chain.isDown('claude')).toBeUndefined();
  f.say('再来'); await f.yuan.settled();
  expect(claude.inputs).toHaveLength(2);
  expect(codex.inputs).toHaveLength(2);
});

it('所有渠道共用一条先后次序；没记过模型的用它报的第一个；关元时关掉 CLI 大脑', async () => {
  const { f, claude, codex } = setup();
  f.say('一', 'telegram'); await f.yuan.settled();
  expect(claude.inputs[0]).toMatchObject({ model: 'opus', effort: 'high', channel: 'telegram' });
  f.yuan.chain.setChain(['codex', 'claude', 'deepseek']);
  f.say('二', 'web'); await f.yuan.settled();
  expect(codex.inputs[0]).toMatchObject({ model: (await codex.listModels())[0]?.id, channel: 'web' });
  expect(claude.inputs).toHaveLength(1);
  await f.yuan.close();
  expect(claude.closed && codex.closed).toBe(true);
});

it('DeepSeek 的系统提示只有不变段，现场跟着本轮来话走；CLI 拿到的是拆开的几段', async () => {
  const { f, claude, codex } = setup();
  mkdirSync(join(f.dataDir, 'soul'), { recursive: true }); writeFileSync(join(f.dataDir, 'soul', 'SOUL.md'), '我是元·人设');
  claude.mode = 'rate_limit'; codex.mode = 'auth'; f.fake.plan.push({ text: 'deepseek 在' });
  f.say('在吗'); await f.yuan.settled();
  const prompt = required(claude.inputs[0]).prompt;
  const messages = f.body(0).messages;
  expect(messages.find((m) => m.role === 'system')?.content).toBe(prompt.system);
  expect(prompt.system).not.toContain('<yuan_data kind="scene">');
  expect(prompt.turn).toContain('<yuan_data kind="scene">');
  const asked = JSON.stringify(messages.filter((m) => m.role === 'user').at(-1)?.content);
  expect(asked).toContain('<元·本轮背景>'); expect(asked).toContain('kind=\\"scene\\"'); expect(asked).toContain('在吗');
  const { soul, agents, skills } = readSoul(f.dataDir);
  expect(prompt.stable).toBe(stablePrompt({ soul, agents, crew: FRONT_RULES, skills })); expect(prompt.stable).toContain('我是元·人设');
  expect(prompt.turn).not.toContain('我是元·人设');
});

// 几十字节的真 PNG：1×1 像素。
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const pngFile = (dir: string, name = 'cat.png') => { const path = join(dir, name); writeFileSync(path, Buffer.from(PNG, 'base64')); return path; };

it('主人发来的图跟着那句话进大脑：pending 带图，.txt 附件不算图', async () => {
  const { f, claude } = setup();
  const dir = mkdtempSync(join(tmpdir(), 'yuan-img-'));
  const png = pngFile(dir); const txt = join(dir, 'note.txt'); writeFileSync(txt, '一段字');
  acceptInput({ writer: f.writer, ledger: f.ledger, yuan: f.yuan }, { source: 'chat', via: 'web', text: '看看这张', files: [png, txt] });
  await f.yuan.settled();
  expect(required(claude.inputs[0]).pending[0]?.images).toEqual([{ path: png, mime: 'image/png' }]);
  f.say('没图的话'); await f.yuan.settled();
  expect(required(claude.inputs[1]).pending[0]).not.toHaveProperty('images');
  expect(required(claude.inputs[1]).history.find((m) => m.text.includes('看看这张'))?.images).toEqual([{ path: png, mime: 'image/png' }]);
});

it('次序里只剩一家 CLI：限流记倒下后下一轮照问，答上了就不算倒下；再限流是暂时连不上', async () => {
  const { f, codex } = setup();
  await f.yuan.chain.disconnect('deepseek'); await f.yuan.chain.disconnect('claude');
  expect(f.yuan.chain.order()).toEqual(['codex']);
  codex.mode = 'rate_limit';
  f.say('一'); await f.yuan.settled();
  expect(f.yuan.chain.isDown('codex')).toBeDefined();
  codex.mode = 'ok';
  f.say('二'); await f.yuan.settled();
  expect(codex.inputs).toHaveLength(2);
  expect(f.replies().at(-1)).toMatchObject({ text: expect.stringContaining('codex：') });
  expect(f.yuan.chain.isDown('codex')).toBeUndefined();
  codex.mode = 'rate_limit';
  f.say('三'); await f.yuan.settled();
  expect(f.events.findLast(e => e.type === 'chat.done')).toMatchObject({ data: { ok: false } });
  expect(f.turns().at(-1)).toMatchObject({ status: 'failed' });
  expect(JSON.stringify(f.events.findLast(e => e.type === 'chat.done'))).toContain('暂时连不上模型');
});

it('次序是空的：这一轮失败，说先后次序里没有能用的模型', async () => {
  const { f } = setup();
  for (const id of ['claude', 'codex', 'deepseek']) await f.yuan.chain.disconnect(id);
  f.say('在吗'); await f.yuan.settled();
  expect(f.events.findLast(e => e.type === 'chat.done')).toMatchObject({ data: { ok: false, hint: '在模型页连上一家，消息会接着处理，不用重发。' } });
  expect(JSON.stringify(f.events.findLast(e => e.type === 'chat.done'))).toContain('先后次序里没有能用的模型，消息已记录');
});

it('次序还有别家时，倒下的那家这一轮一次都不问', async () => {
  const { f, claude, codex } = setup();
  claude.mode = 'rate_limit';
  f.say('一'); await f.yuan.settled();
  f.say('二'); await f.yuan.settled();
  expect(claude.inputs).toHaveLength(1);
  expect(codex.inputs).toHaveLength(2);
});

it('大脑链：第一次读把次序去掉停用的记成主人挑的；挑它只管谁当大脑，不动模型页次序', () => {
  const f = yuanFixture({ brains: { claude: new ScriptedBrain('claude', () => 'x'), codex: new ScriptedBrain('codex', () => 'x') } });
  const { chain } = f.yuan;
  const order = chain.order();
  chain.setOff('claude', true);
  expect(chain.chain()).toEqual(order.filter((id) => id !== 'claude'));
  chain.setChain(['codex']);
  expect(chain.chain()).toEqual(['codex']);
  expect(chain.order()).toEqual(order);
});

it('大脑链：新连上的不自动当大脑，一个大脑都没有才顶上；断开从链里拿掉', async () => {
  const f = yuanFixture({ brains: { claude: new ScriptedBrain('claude', () => 'x'), codex: new ScriptedBrain('codex', () => 'x') } });
  const { chain } = f.yuan;
  chain.setChain(['codex']);
  chain.adopt('claude');
  expect(chain.chain()).toEqual(['codex']);
  chain.setChain([]);
  chain.adopt('claude');
  expect(chain.chain()).toEqual(['claude']);
  chain.forget('claude');
  expect(chain.chain()).toEqual([]);
});

it('大脑链：links 跟着链走；bot 挑的这家连着没停用就排第一，哪怕不在链里', async () => {
  const claude = new ScriptedBrain('claude', () => 'x'); const codex = new ScriptedBrain('codex', () => 'x');
  const f = yuanFixture({ brains: { claude, codex } });
  const { chain } = f.yuan;
  chain.setChain(['claude']);
  expect((await chain.links(new Map())).links.map((l) => l.brain.id)).toEqual(['claude']);
  const own = await chain.links(new Map(), { brain: 'codex', model: null, effort: null });
  expect(own).toMatchObject({ preferred: 'codex', own: true });
  expect(own.links.map((l) => l.brain.id)).toEqual(['codex', 'claude']);
  chain.setOff('codex', true);
  expect((await chain.links(new Map(), { brain: 'codex', model: null, effort: null })).own).toBe(false);
});
