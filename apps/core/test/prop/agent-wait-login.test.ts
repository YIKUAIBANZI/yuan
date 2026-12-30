import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { CoreEvent } from '@yuan/shared';
import { zeroUsage } from '../../src/agent/brain/types.ts';
import type { Availability, BrainId, BrainTurn, BrainTurnInput, BrainTurnResult } from '../../src/agent/brain/types.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { ScriptedBrain } from '../fakes/scripted-brain.ts';
import { forAll } from './kit.ts';

afterEach(() => { vi.useRealTimers(); });

/** 每一轮照当场给的剧本走的假大脑。 */
class Played extends ScriptedBrain {
  play!: (input: BrainTurnInput) => Promise<BrainTurnResult>;
  constructor(id: BrainId) { super(id, () => ''); }
  override startTurn(input: BrainTurnInput): BrainTurn {
    this.inputs.push(input);
    return { steer: () => {}, abort: () => {}, done: this.play(input) };
  }
}
type Op = 'wait' | 'say' | 'word' | 'quiet';

it('任意出字与插话时序：wait_ms 只在第一个真发出的字那一刻、按那时批里主人最早的话算，从不为负', async () => {
  const brain = new Played('codex');
  let ownerAt: number | undefined; const firstSent = new Map<string, number | null>();
  const events: CoreEvent[] = [];
  const f = yuanFixture({ brains: { codex: brain }, ackJudge: null, voiceModel: null,
    emit: (e) => { events.push(e); if (e.type === 'chat.delta' && !firstSent.has(e.data.turn_id)) firstSent.set(e.data.turn_id, ownerAt === undefined ? null : Date.now() - ownerAt); } });
  f.yuan.chain.setChain(['codex']);
  const rows = () => readdirSync(join(f.dataDir, 'logs')).filter((n) => n.startsWith('core-'))
    .flatMap((n) => readFileSync(join(f.dataDir, 'logs', n), 'utf8').split('\n').filter(Boolean))
    .map((l) => JSON.parse(l) as { type: string; turn_id: string; wait_ms: number | null }).filter((l) => l.type === 'context');
  const seen = { chat: 0, background: 0, lateOwner: 0, heldThenSent: 0, silent: 0 };
  let clock = Date.parse('2026-12-01T10:00:00+08:00');
  await forAll((d) => ({ chat: d.bool(), ops: d.list((x) => x.pick<Op>(['wait', 'wait', 'say', 'say', 'word', 'word', 'quiet']), 0, 8) }), async ({ chat, ops }) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(clock += 3_600_000);
    ownerAt = undefined; firstSent.clear();
    const before = rows().length; let held = false; let late = false;
    const say = () => { ownerAt ??= Date.now(); f.say('话'); };
    let scripted = false;
    brain.play = async (input) => {
      // 没进模型的插话会另起一轮：那一轮只应一声，不然剧本里的插话没完没了。
      if (scripted) {
        input.onEvent({ type: 'message_start', role: 'assistant' });
        input.onEvent({ type: 'text', delta: '嗯' });
        input.onEvent({ type: 'message_end' });
        return { status: 'finished', text: '嗯', lastText: '嗯', stopReason: 'stop', usage: zeroUsage(), errorStatus: null, retry: false };
      }
      scripted = true;
      await new Promise((r) => setImmediate(r));
      let text = ''; let last = '';
      const message = (body: string) => {
        input.onEvent({ type: 'message_start', role: 'assistant' });
        input.onEvent({ type: 'text', delta: body });
        input.onEvent({ type: 'message_end' });
        text += body; last = body;
      };
      for (const op of ops) {
        if (op === 'wait') vi.setSystemTime(Date.now() + 7_000);
        else if (op === 'say') { if (!chat && firstSent.size) late = true; say(); }
        else if (op === 'word') message('字');
        else { message('NO_REPLY'); held ||= firstSent.size === 0; vi.setSystemTime(Date.now() + 3_000); }
      }
      if (!ops.includes('word')) message('NO_REPLY');
      return { status: 'finished', text, lastText: last, stopReason: 'stop', usage: zeroUsage(), errorStatus: null, retry: false };
    };
    if (chat) say(); else f.tick('巡检', '看一下');
    await f.yuan.settled();
    // 插话可能另起一轮，只看头一轮那行。
    const row = rows()[before] as { turn_id: string; wait_ms: number | null };
    const wait = row.wait_ms;
    const want = firstSent.get(row.turn_id) ?? null;
    vi.useRealTimers();
    expect(wait).toBe(want);
    if (wait !== null) expect(wait).toBeGreaterThanOrEqual(0);
    if (chat) seen.chat++; else seen.background++;
    if (late) seen.lateOwner++;
    if (held && want !== null) seen.heldThenSent++;
    if (want === null) seen.silent++;
  }, { runs: 60 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(5);
});

const FRESH = 10 * 60_000;
it('任意成败与时间推进：十分钟内探到过且之后没失败就不再探登录，失败后下一次必探', async () => {
  let at = Date.parse('2026-12-01T10:00:00+08:00');
  let probes = 0;
  class Counting extends ScriptedBrain {
    override async detect(): Promise<Availability> { probes++; return { ok: true }; }
  }
  const claude = new Counting('claude', () => '答');
  const f = yuanFixture({ brains: { claude, codex: new ScriptedBrain('codex', () => '备') }, ackJudge: null, voiceModel: null, now: () => new Date(at) });
  f.yuan.chain.setChain(['claude', 'codex']);
  f.yuan.chain.setPick('claude', { model: 'm', effort: null });
  const seen = { skipped: 0, expired: 0, afterFail: 0 };
  await forAll((d) => d.list((x) => ({ minutes: x.pick([0, 1, 4, 9, 10, 11, 30]), mode: x.pick(['ok', 'ok', 'ok', 'auth', 'other'] as const) }), 1, 7), async (turns) => {
    f.yuan.chain.loggedIn.clear(); claude.mode = 'ok'; await f.yuan.chain.tick();
    let probedAt: number | undefined; let failed = false;
    for (const { minutes, mode } of turns) {
      at += minutes * 60_000;
      claude.mode = mode;
      const stale = probedAt === undefined || at - probedAt >= FRESH;
      const before = probes; const asked = claude.inputs.length;
      f.say('话'); await f.yuan.settled();
      const tries = claude.inputs.length - asked;
      expect(tries).toBeGreaterThan(0);
      if (mode === 'ok') {
        expect(probes - before).toBe(stale ? 1 : 0);
        if (stale) probedAt = at;
        if (failed) seen.afterFail++; else if (!stale) seen.skipped++; else if (minutes >= 10) seen.expired++;
        failed = false;
      } else {
        // 失败的那次忘掉缓存：同一轮里的重试也得重新探。
        expect(probes - before).toBe((stale ? 1 : 0) + tries - 1);
        probedAt = undefined; failed = true;
        claude.mode = 'ok'; await f.yuan.chain.tick();
      }
    }
  }, { runs: 40 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(5);
});
