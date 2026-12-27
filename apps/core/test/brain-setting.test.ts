import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { findIn, scanAgents } from '../src/agent/brain/catalog.ts';
import type { AgentShelf } from '../src/agent/brain/chain.ts';
import { BrainPermits } from '../src/agent/brain/permits.ts';
import { agentRegistry } from '../src/agent/brain/registry.ts';
import { settingTools } from '../src/agent/tools/settings.ts';
import type { ToolEnv } from '../src/agent/types.ts';
import { mountBrain } from '../src/http/brain.ts';
import { yuanFixture } from './agent-helpers.ts';
import { ScriptedBrain } from './fakes/scripted-brain.ts';
import { fakeKeychain, testLive } from './helpers.ts';

// 假 agent：goose 的型号 a 有档位 low/high（默认 low），b 没有档位；hermes 的型号 x 档位 medium/high。
function rig() {
  const bin = mkdtempSync(join(tmpdir(), 'yuan-bin-'));
  for (const n of ['goose', 'hermes']) { const p = join(bin, n); writeFileSync(p, '#!/bin/sh\n'); chmodSync(p, 0o755); }
  const found = scanAgents([bin]);
  const goose = Object.assign(new ScriptedBrain('goose', () => 'g'), { listModels: async () => [{ id: 'a', label: 'A', efforts: ['low', 'high'], defaultEffort: 'low' }, { id: 'b', label: 'B', efforts: [] }] });
  const hermes = Object.assign(new ScriptedBrain('hermes', () => 'h'), { listModels: async () => [{ id: 'x', label: 'X', efforts: ['medium', 'high'] }] });
  const shelf: AgentShelf = { installed: () => [...found.keys()], rescan: () => {}, make: (id) => id === 'goose' ? goose : id === 'hermes' ? hermes : undefined, path: (id) => found.get(id), find: (c) => findIn([bin], c) };
  let desk: ReturnType<typeof mountBrain> | undefined;
  const toolFactories = [settingTools({ ledger: undefined as never, live: undefined as never, emit: () => {}, brain: () => desk })];
  return { shelf, toolFactories, setDesk: (d: typeof desk) => { desk = d; } };
}

async function setup(withTurns = false) {
  const r = rig();
  const f = yuanFixture({ agents: r.shelf, ...(withTurns && { toolFactories: r.toolFactories }) });
  f.yuan.chain.connect('goose'); f.yuan.chain.connect('hermes');
  let changed = 0;
  const desk = mountBrain(new Hono(), { chain: f.yuan.chain, models: f.yuan.models, permits: new BrainPermits(f.ledger, { onChange: () => {} }), ledger: f.ledger, live: testLive(f.config),
    security: { env: {}, runSecurity: fakeKeychain().runSecurity }, registry: agentRegistry(async () => ({ agents: [] })), changed: () => { changed++; } });
  r.setDesk(desk);
  const tool = settingTools({ ledger: f.ledger, live: testLive(f.config), emit: () => {}, brain: () => desk })({ turn: { turnId: 't' } } as ToolEnv).find((t) => t.name === 'change_setting');
  const call = async (value: object) => ((await tool?.execute('x', { setting: 'brain', value })) as { details: { text: string } }).details.text;
  const view = async (id: string) => (await desk.snapshot()).brains.find((b) => b.id === id);
  return { f, desk, call, view, changed: () => changed };
}

describe('元在聊天里换接话的模型', () => {
  it('只看：说出现在接话的和能选的，什么都不动、不推事件', async () => {
    const { f, call, changed } = await setup();
    const order = f.yuan.chain.order();
    const text = await call({});
    expect(text).toContain('现在接话的是');
    expect(text).toContain('能选的：');
    expect(text).toContain('goose');
    expect(text).toContain('hermes');
    expect(f.yuan.chain.order()).toEqual(order);
    expect(f.yuan.chain.brainPick('goose')).toBeUndefined();
    expect(changed()).toBe(0);
  });

  it('换哪家：那家排到大脑链第一，推一次 brain.changed', async () => {
    const { f, call, changed } = await setup();
    const text = await call({ brain: 'goose' });
    expect(f.yuan.chain.chain()[0]).toBe('goose');
    expect(text).toContain('改好了：现在接话的是 goose');
    expect(changed()).toBe(1);
  });

  it('换型号和档位；换到没有档位的型号，档位落空', async () => {
    const { call, view } = await setup();
    await call({ brain: 'goose' });
    await call({ model: 'a', effort: 'high' });
    expect((await view('goose'))?.brain_pick).toEqual({ model: 'a', effort: 'high' });
    await call({ model: 'b' });
    expect((await view('goose'))?.brain_pick).toEqual({ model: 'b', effort: null });
  });

  it('跟默认走：专门挑的清掉，返回里说跟这家默认走', async () => {
    const { call, view } = await setup();
    await call({ brain: 'goose', model: 'a', effort: 'high' });
    expect((await view('goose'))?.brain_pick).toBeTruthy();
    const text = await call({ model: null });
    expect((await view('goose'))?.brain_pick).toBeUndefined();
    expect(text).toContain('（跟这家默认走）');
  });

  it('一次换家加型号，两样都生效', async () => {
    const { f, call, view } = await setup();
    await call({ brain: 'hermes', model: 'x' });
    expect(f.yuan.chain.chain()[0]).toBe('hermes');
    expect((await view('hermes'))?.brain_pick?.model).toBe('x');
  });

  it('校验失败：没有的家、没有的型号、型号没有的档位，都原样不动并列出能选的', async () => {
    const { f, call, changed } = await setup();
    await call({ brain: 'goose', model: 'b' });
    const order = f.yuan.chain.order();
    const pick = f.yuan.chain.brainPick('goose');
    const before = changed();
    for (const value of [{ brain: 'nope' }, { model: 'zzz' }, { model: 'b', effort: 'high' }, { effort: 'high' }]) {
      const text = await call(value);
      expect(text.startsWith('没改：')).toBe(true);
      expect(text).toContain('能选的：');
    }
    expect(f.yuan.chain.order()).toEqual(order);
    expect(f.yuan.chain.brainPick('goose')).toEqual(pick);
    expect(changed()).toBe(before);
  });

  it('停用的型号不在能选的里，也选不上', async () => {
    const { f, call, view } = await setup();
    f.yuan.chain.setModelPrefs('goose', { off: ['b'], starred: [], order: [] });
    const text = await call({ brain: 'goose' });
    expect(text).not.toMatch(/\bb（B）/);
    const refused = await call({ brain: 'goose', model: 'b' });
    expect(refused.startsWith('没改：')).toBe(true);
    expect((await view('goose'))?.brain_pick).toBeUndefined();
  });

  it('主人说「换成 goose」，元这一轮调 change_setting，打头的就是 goose', async () => {
    const { f } = await setup(true);
    f.fake.plan.push({ toolCalls: [{ name: 'change_setting', arguments: { setting: 'brain', value: { brain: 'goose' } } }] }, { text: '换好了' });
    f.say('换成 goose');
    await f.yuan.settled();
    expect(f.yuan.chain.chain()[0]).toBe('goose');
  });
});
