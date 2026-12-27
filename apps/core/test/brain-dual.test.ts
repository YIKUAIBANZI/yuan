import { describe, expect, it } from 'vitest';
import { DualBrain } from '../src/agent/brain/dual.ts';
import { zeroUsage } from '../src/agent/brain/types.ts';
import type { Availability, BrainEvent, BrainFailure, BrainProvider, BrainTurnInput, BrainTurnResult } from '../src/agent/brain/types.ts';

/** 每轮按剧本回：ok 说一句；其余按失败分类回，spoke 表示倒下前已经出过字。 */
type Script = 'ok' | { failure: BrainFailure; spoke?: true };
function stub(name: string, detect: Availability = { ok: true }) {
  const script: Script[] = []; const turns: string[] = [];
  const brain: BrainProvider = {
    id: 'claude', detect: async () => detect, health: async () => detect, listModels: async () => [{ id: name, label: name, efforts: [] }],
    close: async () => {},
    startTurn: (input) => {
      turns.push(input.turnId); const step = script.shift() ?? 'ok';
      const say = (text: string) => { input.onEvent({ type: 'message_start', role: 'assistant' }); input.onEvent({ type: 'text', delta: text }); input.onEvent({ type: 'message_end' }); };
      const base = { usage: zeroUsage(), errorStatus: null, retry: false, stopReason: 'stop', text: '', lastText: '' };
      let result: BrainTurnResult;
      if (step === 'ok') { say(name); result = { ...base, status: 'finished', text: name, lastText: name }; }
      else { if (step.spoke) say('半句'); result = { ...base, status: 'error', failure: step.failure, stopReason: 'error' }; }
      return { done: Promise.resolve(result), abort: () => {}, steer: () => {} };
    },
  };
  return { brain, script, turns };
}
function fixture(nativeDetect?: Availability) {
  let now = 0; const native = stub('native', nativeDetect); const acp = stub('acp');
  const dual = new DualBrain({ native: native.brain, acp: acp.brain, now: () => now });
  const events: BrainEvent[] = [];
  const turn = (turnId: string) => dual.startTurn({ channel: 'web', turnId, prompt: { stable: '', memory: '', summary: '', turn: '', system: '' }, history: [], pending: [], tools: [],
    blockTool: () => undefined, model: 'm', onEvent: (e) => { events.push(e); } } satisfies BrainTurnInput).done;
  return { dual, native, acp, turn, events, tick: (ms: number) => { now += ms; } };
}

describe('DualBrain', () => {
  it('原生没装：detect 交 ACP 的结果，之后走 ACP', async () => {
    const f = fixture({ ok: false, reason: '未安装', missing: true });
    expect(await f.dual.detect()).toEqual({ ok: true }); expect(f.dual.transport()).toBe('acp');
    expect(await f.dual.listModels()).toEqual([{ id: 'acp', label: 'acp', efforts: [] }]);
    expect((await f.turn('t1')).text).toBe('acp');
  });

  it('原生没登录：照原样报，不退', async () => {
    const f = fixture({ ok: false, reason: '未登录', command: 'claude' });
    expect(await f.dual.detect()).toEqual({ ok: false, reason: '未登录', command: 'claude' }); expect(f.dual.transport()).toBe('native');
  });

  it('原生开口前起不来：同一轮换 ACP 重跑，之后留在 ACP；15 分钟后先回原生试', async () => {
    const f = fixture(); f.native.script.push({ failure: 'spawn' });
    const r = await f.turn('t1');
    expect(r).toMatchObject({ status: 'finished', text: 'acp' }); expect(f.dual.transport()).toBe('acp');
    expect(f.native.turns).toEqual(['t1']); expect(f.acp.turns).toEqual(['t1']);
    expect(f.events.filter((e) => e.type === 'text')).toEqual([{ type: 'text', delta: 'acp' }]);
    f.tick(14 * 60_000); await f.turn('t2'); expect(f.acp.turns).toEqual(['t1', 't2']); expect(f.native.turns).toEqual(['t1']);
    f.tick(60_000); expect((await f.turn('t3')).text).toBe('native'); expect(f.dual.transport()).toBe('native');
  });

  it('握手没过退到 ACP 后，看板再问一遍（detect）也还是 ACP；到点才回原生', async () => {
    const f = fixture();
    f.native.script.push({ failure: 'spawn' });
    await f.turn('t1');
    expect(await f.dual.detect()).toEqual({ ok: true }); expect(f.dual.transport()).toBe('acp');
    f.tick(15 * 60_000);
    await f.dual.detect(); expect(f.dual.transport()).toBe('native');
  });

  it('回原生试还是起不来：这一轮照样 ACP 接，再等 15 分钟', async () => {
    const f = fixture(); f.native.script.push({ failure: 'spawn' }, { failure: 'spawn' });
    await f.turn('t1'); f.tick(15 * 60_000);
    expect((await f.turn('t2')).text).toBe('acp'); expect(f.native.turns).toEqual(['t1', 't2']);
    f.tick(60_000); await f.turn('t3'); expect(f.native.turns).toEqual(['t1', 't2']);
  });

  it.each([{ failure: 'rate_limit' as const }, { failure: 'auth' as const }, { failure: 'spawn' as const, spoke: true as const }])('%o 不退 ACP', async (step) => {
    const f = fixture(); f.native.script.push(step);
    expect(await f.turn('t1')).toMatchObject({ status: 'error', failure: step.failure });
    expect(f.acp.turns).toEqual([]); expect(f.dual.transport()).toBe('native');
  });

  it('两条都起不来：报 spawn 给降级链', async () => {
    const f = fixture(); f.native.script.push({ failure: 'spawn' }); f.acp.script.push({ failure: 'spawn' });
    expect(await f.turn('t1')).toMatchObject({ status: 'error', failure: 'spawn' });
  });

  it('login 只在原生有时才有', () => {
    expect(fixture().dual.login).toBeUndefined();
    const native = stub('native'); native.brain.login = async () => ({ url: 'x' }) as never;
    expect(new DualBrain({ native: native.brain, acp: stub('acp').brain }).login).toBeTypeOf('function');
  });

  it('后台一次问答跟当前连接方式；没有能力时不上报', async () => {
    expect(fixture().dual.once).toBeUndefined();
    const native = stub('native'); const acp = stub('acp');
    native.brain.once = async (o) => ({ text: `native ${o.prompt}`, usage: zeroUsage() });
    acp.brain.once = async (o) => ({ text: `acp ${o.prompt}`, usage: zeroUsage() });
    let mode: 'native' | 'acp' = 'native';
    const dual = new DualBrain({ native: native.brain, acp: acp.brain, mode: () => mode });
    const input = { system: 's', prompt: '正文', model: 'm', timeoutMs: 1000 };
    expect((await dual.once?.(input))?.text).toBe('native 正文');
    mode = 'acp';
    expect((await dual.once?.(input))?.text).toBe('acp 正文');
  });
});
