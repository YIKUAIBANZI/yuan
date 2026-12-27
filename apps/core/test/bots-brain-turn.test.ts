import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { BotView } from '@yuan/shared';
import { acceptInput } from '../src/agent/input.ts';
import { Bots } from '../src/bots/service.ts';
import { loadWorkers } from '../src/workers/registry.ts';
import { yuanFixture } from './agent-helpers.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';

async function rig() {
  const claude = new ScriptedBrain('claude', () => 'claude 答');
  const codex = new ScriptedBrain('codex', () => 'codex 答');
  const f = yuanFixture({ brains: { claude, codex } });
  f.yuan.chain.setChain(['claude', 'codex', 'deepseek']);
  f.yuan.chain.setPick('claude', { model: 'opus', effort: 'high' });
  const bots = new Bots({ ledger: f.ledger, dataDir: f.dataDir, workers: loadWorkers(join(f.dataDir, 'config/workers.yaml')), model: async () => '[]', stop: async () => undefined, emit: () => {} });
  const bot = await bots.create({ name: '记账', role: '帮主人记账。' }) as BotView;
  // 建好就有一轮到岗（还没挑大脑，走元的链）：先跑掉，下面数的只是之后的轮。
  f.yuan.kick(); await f.yuan.settled();
  claude.inputs.length = 0;
  const deps = { writer: f.writer, ledger: f.ledger, yuan: f.yuan };
  const botSay = async (text: string, conv = bot.conv) => { acceptInput(deps, { source: 'chat', via: 'web', text, conv }); await f.yuan.settled(); };
  const mainSay = async (text: string) => { f.say(text); await f.yuan.settled(); };
  const switches = () => f.ledger.db.prepare('SELECT channel, from_brain, to_brain, reason FROM brain_switches ORDER BY id').all();
  return { f, claude, codex, bots, bot, botSay, mainSay, switches, deps };
}
const pickCodex = (r: Awaited<ReturnType<typeof rig>>, model: string | null = 'gpt-x', effort: string | null = 'high') =>
  r.bots.patch(r.bot.id, { brain: { brain: 'codex', model, effort } });

it('挑了 codex 的 bot：它那一轮 codex 答、用挑的型号和档位；元的轮仍是 claude', async () => {
  const r = await rig();
  pickCodex(r);
  await r.botSay('记一笔');
  expect(r.codex.inputs.at(-1)).toMatchObject({ model: 'gpt-x', effort: 'high' });
  expect(r.claude.inputs).toHaveLength(0);
  expect(r.f.replies().at(-1)).toMatchObject({ text: 'codex 答' });
  expect(r.f.replies().at(-1)).not.toHaveProperty('brain');
  await r.mainSay('随便聊聊');
  expect(r.claude.inputs.at(-1)).toMatchObject({ model: 'opus', effort: 'high' });
  expect(r.codex.inputs).toHaveLength(1);
  expect(r.f.replies().at(-1)).toMatchObject({ text: 'claude 答' });
});

it('model 为 null：用这家在模型页的默认，不用元当大脑专门挑的', async () => {
  const r = await rig();
  r.f.yuan.chain.setPick('codex', { model: 'codex-default-pick', effort: 'low' });
  r.f.yuan.chain.setBrainPick('codex', { model: 'brain-only-pick', effort: 'high' });
  pickCodex(r, null, null);
  await r.botSay('记一笔');
  expect(r.codex.inputs.at(-1)).toMatchObject({ model: 'codex-default-pick', effort: 'low' });
});

it('codex 这一轮限流：换到元的链上 claude 答，回话带小标，记一笔切换；之后元的轮正常不带小标', async () => {
  const r = await rig();
  pickCodex(r);
  r.codex.mode = 'rate_limit';
  await r.botSay('记一笔');
  expect(r.f.replies().at(-1)).toMatchObject({ text: 'claude 答', brain: 'claude' });
  expect(r.switches()).toEqual([{ channel: 'web', from_brain: 'codex', to_brain: 'claude', reason: 'rate_limit' }]);
  await r.mainSay('随便聊聊');
  expect(r.f.replies().at(-1)).toMatchObject({ text: 'claude 答' });
  expect(r.f.replies().at(-1)).not.toHaveProperty('brain');
  expect(r.switches()).toHaveLength(1);
});

it('元的轮和 bot 的轮交替，各自那家都正常：不刷切换记录', async () => {
  const r = await rig();
  pickCodex(r);
  for (const t of ['一', '二', '三']) { await r.mainSay(`元${t}`); await r.botSay(`bot${t}`); }
  expect(r.claude.inputs).toHaveLength(3);
  expect(r.codex.inputs).toHaveLength(3);
  expect(r.switches()).toEqual([]);
});

it('codex 被停用：bot 这一轮照跟元，值原样；接回来又由 codex 答', async () => {
  const r = await rig();
  pickCodex(r);
  r.f.yuan.chain.setOff('codex', true);
  await r.botSay('记一笔');
  expect(r.f.replies().at(-1)).toMatchObject({ text: 'claude 答' });
  expect(r.f.replies().at(-1)).not.toHaveProperty('brain');
  expect(r.codex.inputs).toHaveLength(0);
  expect(r.bots.list().bots[0]?.brain).toEqual({ brain: 'codex', model: 'gpt-x', effort: 'high' });
  r.f.yuan.chain.setOff('codex', false);
  await r.botSay('再记一笔');
  expect(r.f.replies().at(-1)).toMatchObject({ text: 'codex 答' });
  expect(r.switches()).toEqual([]);
});

it('codex 被断开：bot 这一轮照跟元，值原样留着', async () => {
  const r = await rig();
  pickCodex(r);
  await r.f.yuan.chain.disconnect('codex');
  await r.botSay('记一笔');
  expect(r.f.replies().at(-1)).toMatchObject({ text: 'claude 答' });
  expect(r.bots.list().bots[0]?.brain).toEqual({ brain: 'codex', model: 'gpt-x', effort: 'high' });
});

it('bot 下面的旁聊也用 bot 挑的那家', async () => {
  const r = await rig();
  pickCodex(r);
  r.f.ledger.db.prepare("INSERT INTO conversations(id,kind,parent_id,title,position,created_at) VALUES('cnv-side','side',?,'旁聊',99,?)").run(r.bot.conv, new Date().toISOString());
  await r.botSay('这个想法怎么看', 'cnv-side');
  expect(r.codex.inputs.at(-1)).toMatchObject({ model: 'gpt-x', effort: 'high' });
  expect(r.claude.inputs).toHaveLength(0);
});

it('bot 的定时：这一轮也用 bot 挑的那家', async () => {
  const r = await rig();
  pickCodex(r);
  acceptInput(r.deps, { source: 'schedule', scheduleName: '月报', text: '出月报', conv: r.bot.conv });
  await r.f.yuan.settled();
  expect(r.codex.inputs.at(-1)).toMatchObject({ model: 'gpt-x', effort: 'high' });
  expect(r.claude.inputs).toHaveLength(0);
});
