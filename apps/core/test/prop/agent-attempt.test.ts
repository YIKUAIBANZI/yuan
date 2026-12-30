import { afterEach, expect, it, vi } from 'vitest';
import { zeroUsage } from '../../src/agent/brain/types.ts';
import type { BrainEvent, BrainId, BrainTurn, BrainTurnInput, BrainTurnResult } from '../../src/agent/brain/types.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { ScriptedBrain } from '../fakes/scripted-brain.ts';
import { forAll, product } from './kit.ts';

afterEach(() => { vi.useRealTimers(); });

const result = (status: 'finished' | 'aborted', text: string, lastText = text): BrainTurnResult =>
  ({ status, text, lastText, stopReason: status === 'finished' ? 'stop' : 'aborted', usage: zeroUsage(), errorStatus: null, retry: status !== 'finished' });
/** 每一轮照当场给的剧本走的假大脑。 */
class Played extends ScriptedBrain {
  play: (input: BrainTurnInput, aborted: () => boolean) => Promise<BrainTurnResult> = async () => result('finished', '好');
  constructor(id: BrainId) { super(id, () => ''); }
  override startTurn(input: BrainTurnInput): BrainTurn {
    this.inputs.push(input);
    let gone = false;
    const done = this.play(input, () => gone);
    return { steer: () => {}, abort: () => { gone = true; }, done };
  }
}

const GAPS = [1_000, 29_000, 31_000, 100_000, 179_000, 181_000, 900_000];
it('任意事件节奏：有工具在跑就不掐；没在出字时静默过 180 秒、出字中静默过 30 秒才掐，掐了直接换家、不记倒下', async () => {
  const first = new Played('codex'); const backup = new ScriptedBrain('claude', () => '接手');
  const f = yuanFixture({ brains: { codex: first, claude: backup }, ackJudge: null, voiceModel: null });
  f.yuan.chain.setChain(['codex', 'claude']);
  const seen = { cut: 0, lived: 0, longTool: 0, parallel: 0, longThink: 0, midText: 0 };
  await forAll((d) => d.list((x) => ({ gap: x.pick(GAPS), kind: x.pick(['text', 'start', 'start', 'end', 'message', 'open'] as const) }), 1, 8), async (steps) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let expected = false; let said = '';
    const runs = first.inputs.length; const taken = backup.inputs.length;
    first.play = async (input, aborted) => {
      // 独立的钟：只记「几个工具在跑」和「嘴里是不是正在出字」。
      let running = 0; let talking = false; let id = 0; const open: number[] = []; let silent = 0;
      const after = async (gap: number) => {
        const limit = running ? Infinity : talking ? 30_000 : 180_000;
        await vi.advanceTimersByTimeAsync(gap);
        silent += gap;
        if (silent >= limit) expected = true; else if (running && silent > 180_000) seen.longTool++; else if (!talking && silent > 30_000) seen.longThink++;
        if (silent > 30_000 && silent < 180_000 && talking && !running) seen.midText++;
        return !aborted();
      };
      const emit = (e: BrainEvent) => { silent = 0; input.onEvent(e); };
      emit({ type: 'message_start', role: 'assistant' });
      for (const { gap, kind } of steps) {
        if (!await after(gap)) return result('aborted', said);
        if (kind === 'text') { emit({ type: 'text', delta: '字' }); said += '字'; talking = true; }
        else if (kind === 'start') { emit({ type: 'tool_start', id: `t${++id}`, name: 'read_file', args: {} }); open.push(id); running++; talking = false; if (running > 1) seen.parallel++; }
        else if (kind === 'end') { const t = open.shift(); if (t) { emit({ type: 'tool_end', id: `t${t}`, name: 'read_file', result: undefined, isError: false }); running--; } }
        else if (kind === 'message') { emit({ type: 'message_end' }); talking = false; }
        else emit({ type: 'message_start', role: 'assistant' });
      }
      for (const t of open) { emit({ type: 'tool_end', id: `t${t}`, name: 'read_file', result: undefined, isError: false }); running--; }
      emit({ type: 'text', delta: '完' }); said += '完';
      return result('finished', said);
    };
    f.say('在吗'); await f.yuan.settled();
    vi.useRealTimers();
    expect(first.inputs.length - runs, '首选只试一次').toBe(1);
    expect(backup.inputs.length - taken, `该不该掐：${expected}`).toBe(expected ? 1 : 0);
    expect(f.yuan.chain.isDown('codex')).toBeUndefined();
    if (expected) seen.cut++; else seen.lived++;
  }, { runs: 80 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(5);
});

it('穷举大脑在探测、开跑、等结果时抛什么错：同一批话都交给备用大脑，一句不丢', async () => {
  const stages = ['detect', 'start', 'done'] as const;
  const thrown = { Error: new Error('socket closed'), TypeError: new TypeError('fetch failed'), 字符串: 'boom', 空: undefined, 对象: { code: 'ECONNRESET' } };
  let checked = 0;
  for (const [stage, kind, messages] of product(stages, Object.keys(thrown) as (keyof typeof thrown)[], [2])) {
    class Broken extends ScriptedBrain {
      override async detect() { if (stage === 'detect') throw thrown[kind]; return super.detect(); }
      override startTurn(input: BrainTurnInput): BrainTurn {
        if (stage === 'start') throw thrown[kind];
        if (stage === 'done') return { steer() {}, abort() {}, done: Promise.reject(thrown[kind]) };
        return super.startTurn(input);
      }
    }
    const backup = new ScriptedBrain('codex', (i) => i.pending.map((m) => m.text.split('\n').at(-1)).join('、'));
    const f = yuanFixture({ brains: { claude: new Broken('claude', () => '主'), codex: backup }, ackJudge: null });
    f.yuan.chain.setChain(['claude', 'codex']);
    const said = Array.from({ length: messages }, (_, i) => `话${i}`);
    for (const s of said) f.say(s, 'telegram');
    await f.yuan.settled();
    const label = `${stage} ${kind} ${messages}`;
    const handed = backup.inputs.flatMap((i) => i.pending.map((m) => m.text)).join('\n');
    for (const s of said) expect(handed, label).toContain(s);
    expect(f.ledger.pending(), label).toEqual([]);
    expect(f.sends().length, label).toBeGreaterThan(0);
    await f.yuan.close(); checked++;
  }
  expect(checked).toBe(15);
});
