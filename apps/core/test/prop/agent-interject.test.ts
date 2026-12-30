import { expect, it } from 'vitest';
import { asReaction } from '@yuan/shared';
import { acceptInput } from '../../src/agent/input.ts';
import { zeroUsage } from '../../src/agent/brain/types.ts';
import type { BrainId, BrainTurn, BrainTurnInput, BrainTurnResult } from '../../src/agent/brain/types.ts';
import { insertBot } from '../../src/bots/store.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { ScriptedBrain } from '../fakes/scripted-brain.ts';
import { forAll } from './kit.ts';

const result = (status: 'finished', text: string, lastText = text): BrainTurnResult =>
  ({ status, text, lastText, stopReason: 'stop', usage: zeroUsage(), errorStatus: null, retry: false });
/** 每一轮照当场给的剧本走的假大脑。 */
class Played extends ScriptedBrain {
  play: (input: BrainTurnInput, aborted: () => boolean) => Promise<BrainTurnResult> = async () => result('finished', '好');
  steered: string[] = [];
  private onSteer: () => void = () => {};
  constructor(id: BrainId) { super(id, () => ''); }
  nextSteer() { return new Promise<void>((r) => { this.onSteer = r; }); }
  override startTurn(input: BrainTurnInput): BrainTurn {
    this.inputs.push(input);
    let gone = false;
    const done = this.play(input, () => gone);
    return { steer: (id) => { this.steered.push(id); this.onSteer(); }, abort: () => { gone = true; }, done };
  }
}

type Said = 'words' | '👍' | '👌' | 'NO_REPLY';
it('任意插话切分：每段末条是单个表情的，都在当时最后那句上落一个表情；说过的话一句不丢', async () => {
  const brain = new Played('codex');
  const f = yuanFixture({ brains: { codex: brain }, ackJudge: null, voiceModel: null });
  f.yuan.chain.setChain(['codex']);
  const seen = { middle: 0, afterWords: 0, several: 0, quietSeg: 0 };
  let n = 0;
  await forAll((d) => d.list((x) => x.list((y) => y.pick<Said>(['words', '👍', '👌', 'NO_REPLY']), 1, 3), 1, 4), async (segments) => {
    const owner: string[] = []; const words: string[] = [];
    const before = f.replies().length; let failed: unknown;
    brain.play = (input) => play(input).catch((e: unknown) => { failed = e; return result('finished', '坏了'); });
    const play = async (input: BrainTurnInput) => {
      // 开跑返回以后插话才送得进来。
      await new Promise((r) => setImmediate(r));
      let all = ''; let last = '';
      for (const [k, segment] of segments.entries()) {
        for (const m of segment) {
          const text = m === 'words' ? `答${++n}。` : m;
          if (m === 'words') words.push(text);
          input.onEvent({ type: 'message_start', role: 'assistant' });
          input.onEvent({ type: 'text', delta: text });
          input.onEvent({ type: 'message_end' });
          all += text; last = text;
        }
        if (k === segments.length - 1) break;
        const steered = brain.nextSteer();
        owner.push(f.say(`插${k}`).event_id);
        await Promise.race([steered, new Promise((_, no) => setTimeout(() => no(new Error(`插话没送进大脑 ${k}`)), 1000))]);
        input.onEvent({ type: 'message_end', steerId: brain.steered.at(-1) as string });
      }
      return result('finished', all, last);
    };
    owner.push(f.say('问').event_id);
    await f.yuan.settled();
    if (failed) throw failed;
    const replies = f.replies().slice(before) as { text: string; reaction_to?: string }[];
    const want = segments.flatMap((s, k) => (asReaction(s.at(-1) as string) ? [[s.at(-1) as string, owner[k] as string]] : []));
    const pins = replies.filter((r) => r.reaction_to !== undefined).map((r) => [r.text, r.reaction_to as string]);
    const body = replies.filter((r) => r.reaction_to === undefined).map((r) => r.text).join('\n\n');
    expect(body).toBe(words.join('\n\n'));
    // 一个字一个表情都没有时，另有「总得应一声」的规矩，不归这条管。
    if (want.length || words.length) expect([...pins].sort()).toEqual([...want].sort());
    if (segments.slice(0, -1).some((s) => asReaction(s.at(-1) as string))) seen.middle++;
    if (segments.slice(0, -1).some((s) => s.includes('words'))) seen.afterWords++;
    if (want.length > 1) seen.several++;
    if (segments.some((s) => s.at(-1) === 'NO_REPLY')) seen.quietSeg++;
  }, { runs: 60 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(5);
});

/** 挂着不答，插话照收；cut 时按要的方式断开。 */
class Cut extends Played {
  fail = () => {};
  private stop = () => {};
  hang() {
    const down = { ...result('finished', ''), status: 'error' as const, stopReason: 'error', errorStatus: 429, retry: true };
    // 断了就一直断着：轮内的重试也照样失败。
    this.play = () => new Promise((r) => {
      this.fail = () => { this.play = async () => down; r(down); };
      this.stop = () => r({ ...down, status: 'aborted', stopReason: 'aborted', errorStatus: null, retry: false });
    });
  }
  /** 大脑通了以后换成照话作答的那个。 */
  back?: ScriptedBrain;
  override startTurn(input: BrainTurnInput): BrainTurn {
    if (this.back) return this.back.startTurn(input);
    const turn = super.startTurn(input);
    // 收摊时掐得掉，不然旧的 core 关不上。
    return { ...turn, abort: () => this.stop() };
  }
}
const answering = (id: () => string) => new ScriptedBrain('codex', (input) => input.pending.some((m) => m.id === id()) ? '改到三点' : 'NO_REPLY');

type Cutting = '重启' | '重启时大脑还在等' | '大脑断了再接上';
/** 在不是主人开头的轮里插一句话、按 cut 断开再接上，这句话要有回音。 */
async function saidDuring(origin: '定时' | '专岗', cut: Cutting) {
  const brain = new Cut('codex'); brain.hang();
  const f = yuanFixture({ brains: { codex: brain }, ackJudge: null, voiceModel: null });
  f.yuan.chain.setChain(['codex']);
  let conv: string | undefined;
  if (origin === '定时') f.tick('提醒', '到点提醒：喝水');
  else {
    insertBot(f.ledger.db, { name: '记账', role: '记账', skills: [], at: new Date().toISOString() });
    const bot = brain.play;
    brain.play = async (input, aborted) => {
      const assign = input.tools.find((t) => t.name === 'assign_bot');
      if (!assign || f.ledger.db.prepare('SELECT 1 FROM tickets').get()) return bot(input, aborted);
      await assign.execute('a', { bot: '记账', title: '对账', goal: '对', deliverable: '清单', acceptance: ['全'] });
      return result('finished', '派了');
    };
    f.say('派一下');
    await expect.poll(() => f.turns().some((t) => t.source === 'assign'), { timeout: 10_000 }).toBe(true);
    conv = f.ledger.db.prepare("SELECT conv FROM turns WHERE source='assign'").pluck().get() as string;
  }
  await expect.poll(() => brain.inputs.length, { timeout: 10_000 }).toBeGreaterThan(origin === '定时' ? 0 : 1);
  const said = acceptInput(f, { source: 'chat', via: 'web', text: '明天的会改到几点了？', ...(conv && { conv }) }).event_id;
  await expect.poll(() => brain.steered, { timeout: 10_000 }).toContain(said);
  let core = f.yuan;
  if (cut === '大脑断了再接上') {
    brain.fail(); await core.settled();
    brain.back = answering(() => said);
    core.retryWaiting(); await core.settled();
  } else {
    // 旧的 core 停在半路（轮还记着在跑），另开一个读同一本账。
    await f.yuan.close();
    if (cut === '重启时大脑还在等') f.ledger.db.prepare("INSERT INTO brain_waits(conv,notice_id) VALUES (?,'x')").run(conv ?? 'main');
    core = f.open({ brains: { codex: answering(() => said) }, ackJudge: null, voiceModel: null });
    core.chain.setChain(['codex']);
    await core.recoverInterrupted();
  }
  core.kick(); await core.settled(); core.kick(); await core.settled();
  const heard = () => f.replies().some((r) => (r as { inbound_ids: string[] }).inbound_ids.includes(said));
  await expect.poll(heard, { timeout: 10_000, message: `${origin}/${cut}` }).toBe(true);
}

it('定时和交给专岗的轮里插的话，重启或大脑断了再接上都有回音', async () => {
  for (const cut of ['重启', '重启时大脑还在等', '大脑断了再接上'] as const) await saidDuring('定时', cut);
  for (const cut of ['重启', '重启时大脑还在等', '大脑断了再接上'] as const) await saidDuring('专岗', cut);
}, 180_000);
