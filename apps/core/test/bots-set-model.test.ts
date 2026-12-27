// 元和 bot 在聊天里换 bot 的模型：直接调工具，结果落在 bots 表里（和看板资料里点出来的一样）。
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import type { BotView } from '@yuan/shared';
import { findIn, scanAgents } from '../src/agent/brain/catalog.ts';
import type { AgentShelf } from '../src/agent/brain/chain.ts';
import { BrainPermits } from '../src/agent/brain/permits.ts';
import { agentRegistry } from '../src/agent/brain/registry.ts';
import type { ToolEnv } from '../src/agent/types.ts';
import { botBrainTools } from '../src/bots/brain-tool.ts';
import { Bots } from '../src/bots/service.ts';
import { mountBrain } from '../src/http/brain.ts';
import { loadWorkers } from '../src/workers/registry.ts';
import { yuanFixture } from './agent-helpers.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';
import { fakeKeychain, testLive } from './helpers.ts';

// 假 agent：goose 的型号 a 有档位 low/high（默认 low），b 没有档位；hermes 的型号 x 档位 medium/high。
function shelf(): AgentShelf {
  const bin = mkdtempSync(join(tmpdir(), 'yuan-bin-'));
  for (const n of ['goose', 'hermes']) { const p = join(bin, n); writeFileSync(p, '#!/bin/sh\n'); chmodSync(p, 0o755); }
  const found = scanAgents([bin]);
  const goose = Object.assign(new ScriptedBrain('goose', () => 'g'), { listModels: async () => [{ id: 'a', label: 'A', efforts: ['low', 'high'], defaultEffort: 'low' }, { id: 'b', label: 'B', efforts: [] }] });
  const hermes = Object.assign(new ScriptedBrain('hermes', () => 'h'), { listModels: async () => [{ id: 'x', label: 'X', efforts: ['medium', 'high'] }] });
  return { installed: () => [...found.keys()], rescan: () => {}, make: (id) => id === 'goose' ? goose : id === 'hermes' ? hermes : undefined, path: (id) => found.get(id), find: (c) => findIn([bin], c) };
}

async function setup() {
  const f = yuanFixture({ agents: shelf() });
  f.yuan.chain.connect('goose'); f.yuan.chain.connect('hermes');
  const desk = mountBrain(new Hono(), { chain: f.yuan.chain, models: f.yuan.models, permits: new BrainPermits(f.ledger, { onChange: () => {} }), ledger: f.ledger, live: testLive(f.config),
    security: { env: {}, runSecurity: fakeKeychain().runSecurity }, registry: agentRegistry(async () => ({ agents: [] })), changed: () => {} });
  const bots = new Bots({ ledger: f.ledger, dataDir: f.dataDir, workers: loadWorkers(join(f.dataDir, 'config/workers.yaml')), model: async () => '[]', stop: async () => undefined, emit: () => {} });
  const factory = botBrainTools(bots, () => desk);
  const research = await bots.create({ name: '研究员', role: '查资料。' }) as BotView;
  const ledger = await bots.create({ name: '记账', role: '帮主人记账。' }) as BotView;
  const brainOf = (b: BotView) => bots.list().bots.find((x) => x.id === b.id)?.brain;
  const yuanTool = () => factory({ turn: { turnId: 't' } } as ToolEnv).find((t) => t.name === 'set_bot_model');
  const botTool = (b: BotView) => factory({ turn: { turnId: 't' }, bot: { id: b.id, name: b.name, conv: b.conv } } as ToolEnv).find((t) => t.name === 'set_bot_model');
  const run = async (tool: ReturnType<typeof yuanTool>, args: object) => ((await tool?.execute('x', args)) as { details: { text: string } }).details.text;
  const call = (args: object) => run(yuanTool(), args);
  const callAs = (b: BotView, args: object) => run(botTool(b), args);
  return { f, bots, desk, factory, research, ledger, brainOf, yuanTool, botTool, call, callAs };
}

describe('元换某个 bot 的模型', () => {
  it('换一家：型号档位落空，回话说改好了', async () => {
    const s = await setup();
    const text = await s.call({ bot: '研究员', brain: 'hermes' });
    expect(s.brainOf(s.research)).toEqual({ brain: 'hermes', model: null, effort: null });
    expect(text).toContain('改好了');
  });

  it('一次说家和型号、家和型号和档位', async () => {
    const s = await setup();
    await s.call({ bot: '研究员', brain: 'goose', model: 'b' });
    expect(s.brainOf(s.research)).toEqual({ brain: 'goose', model: 'b', effort: null });
    await s.call({ bot: '研究员', brain: 'goose', model: 'a', effort: 'high' });
    expect(s.brainOf(s.research)).toEqual({ brain: 'goose', model: 'a', effort: 'high' });
  });

  it('只说档位：型号一起定成这家默认的那个', async () => {
    const s = await setup();
    await s.call({ bot: '研究员', brain: 'goose' });
    await s.call({ bot: '研究员', effort: 'high' });
    expect(s.brainOf(s.research)).toEqual({ brain: 'goose', model: 'a', effort: 'high' });
  });

  it('换型号档位能留就留，留不了用新型号的默认档', async () => {
    const s = await setup();
    await s.call({ bot: '研究员', brain: 'goose', model: 'a', effort: 'high' });
    await s.call({ bot: '研究员', model: 'b' });
    expect(s.brainOf(s.research)).toEqual({ brain: 'goose', model: 'b', effort: null });
    await s.call({ bot: '研究员', model: 'a' });
    expect(s.brainOf(s.research)).toEqual({ brain: 'goose', model: 'a', effort: 'low' });
  });

  it('换一家同时只说档位：落在新那家默认型号上', async () => {
    const s = await setup();
    await s.call({ bot: '研究员', brain: 'hermes', effort: 'high' });
    expect(s.brainOf(s.research)).toEqual({ brain: 'hermes', model: 'x', effort: 'high' });
  });

  it('brain 填 null 回到跟元；再带型号就没改', async () => {
    const s = await setup();
    await s.call({ bot: '研究员', brain: 'goose', model: 'a', effort: 'high' });
    const refused = await s.call({ bot: '研究员', brain: null, model: 'a' });
    expect(refused).toContain('没改');
    expect(s.brainOf(s.research)).toEqual({ brain: 'goose', model: 'a', effort: 'high' });
    const text = await s.call({ bot: '研究员', brain: null });
    expect(s.brainOf(s.research)).toBeNull();
    expect(text).toContain('跟元');
  });

  it('model 填 null 回到这家默认；再带档位就没改', async () => {
    const s = await setup();
    await s.call({ bot: '研究员', brain: 'goose', model: 'a', effort: 'high' });
    expect(await s.call({ bot: '研究员', model: null, effort: 'high' })).toContain('没改');
    expect(s.brainOf(s.research)).toEqual({ brain: 'goose', model: 'a', effort: 'high' });
    await s.call({ bot: '研究员', model: null });
    expect(s.brainOf(s.research)).toEqual({ brain: 'goose', model: null, effort: null });
  });

  it('它现在跟元时只说型号：没改，提示先说用哪家', async () => {
    const s = await setup();
    const text = await s.call({ bot: '研究员', model: 'a' });
    expect(text).toContain('没改');
    expect(text).toContain('先说用哪家');
    expect(s.brainOf(s.research)).toBeNull();
  });

  it('没有的家、没有的型号、型号没有的档位：没改，bot 原样，列出能选的', async () => {
    const s = await setup();
    await s.call({ bot: '研究员', brain: 'goose', model: 'b' });
    for (const args of [{ brain: 'nope' }, { model: 'zzz' }, { model: 'b', effort: 'high' }]) {
      const text = await s.call({ bot: '研究员', ...args });
      expect(text).toContain('没改');
      expect(text).toContain('goose');
      expect(text).toContain('hermes');
    }
    expect(s.brainOf(s.research)).toEqual({ brain: 'goose', model: 'b', effort: null });
  });

  it('只给名字：只看，说出现状和能选的，什么都不改', async () => {
    const s = await setup();
    const first = await s.call({ bot: '研究员' });
    expect(first).toContain('跟元');
    expect(first).toContain('能选的');
    expect(s.brainOf(s.research)).toBeNull();
    await s.call({ bot: '研究员', brain: 'hermes' });
    const second = await s.call({ bot: '研究员' });
    expect(second).toContain('hermes');
    expect(second).toContain('goose');
    expect(s.brainOf(s.research)).toEqual({ brain: 'hermes', model: null, effort: null });
  });

  it('名字不存在：抛错，列出现有的专岗', async () => {
    const s = await setup();
    await expect(s.call({ bot: '不存在' })).rejects.toThrow(/研究员.*记账|记账.*研究员/);
  });

  it('走 API 的家（deepseek）只有一个型号：填型号没改', async () => {
    const s = await setup();
    const text = await s.call({ bot: '研究员', brain: 'deepseek', model: 'some' });
    expect(text).toContain('没改');
    expect(s.brainOf(s.research)).toBeNull();
  });

  it('desk 没挂上：抛错', async () => {
    const s = await setup();
    const tool = botBrainTools(s.bots, () => undefined)({ turn: { turnId: 't' } } as ToolEnv).find((t) => t.name === 'set_bot_model');
    await expect(tool?.execute('x', { bot: '研究员', brain: 'goose' })).rejects.toThrow();
  });
});

describe('工具表', () => {
  it('没有在岗的 bot 时元那几轮没有这个工具，建了之后有', async () => {
    const f = yuanFixture({ agents: shelf() });
    const bots = new Bots({ ledger: f.ledger, dataDir: f.dataDir, workers: loadWorkers(join(f.dataDir, 'config/workers.yaml')), model: async () => '[]', stop: async () => undefined, emit: () => {} });
    const factory = botBrainTools(bots, () => undefined);
    expect(factory({ turn: { turnId: 't' } } as ToolEnv)).toEqual([]);
    await bots.create({ name: '研究员', role: '查资料。' });
    expect(factory({ turn: { turnId: 't' } } as ToolEnv).map((t) => t.name)).toEqual(['set_bot_model']);
  });
});

describe('bot 换自己的模型', () => {
  it('参数里没有 bot；换的是它自己，另一个 bot 不受影响', async () => {
    const s = await setup();
    const tool = s.botTool(s.research);
    const props = (tool?.parameters as { properties: Record<string, unknown> }).properties;
    expect(props).not.toHaveProperty('bot');
    expect(props).toHaveProperty('brain');
    const text = await s.callAs(s.research, { brain: 'hermes' });
    expect(text).toContain('改好了');
    expect(s.brainOf(s.research)).toEqual({ brain: 'hermes', model: null, effort: null });
    expect(s.brainOf(s.ledger)).toBeNull();
  });

  it('带 bot 参数被拒', async () => {
    const s = await setup();
    await expect(s.callAs(s.research, { bot: '记账', brain: 'hermes' })).rejects.toThrow();
    expect(s.brainOf(s.research)).toBeNull();
    expect(s.brainOf(s.ledger)).toBeNull();
  });

  it('什么都不填是只看：说现状和能选的', async () => {
    const s = await setup();
    const text = await s.callAs(s.research, {});
    expect(text).toContain('跟元');
    expect(text).toContain('goose');
  });
});
