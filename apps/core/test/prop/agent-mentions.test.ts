import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { MessageEntity, UserMessage } from '@yuan/shared';
import { pinTarget, pinWorker } from '../../src/agent/run/turn.ts';
import { zeroUsage } from '../../src/agent/brain/types.ts';
import type { BrainId, BrainTurn, BrainTurnInput, BrainTurnResult } from '../../src/agent/brain/types.ts';
import { acceptInput } from '../../src/agent/input.ts';
import { insertBot } from '../../src/bots/store.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { testWorkers } from '../helpers.ts';
import { ScriptedBrain } from '../fakes/scripted-brain.ts';
import { everyOne, forAll, product, type Draw } from './kit.ts';

const mention = (target: string, kind: 'worker' | 'bot' = 'worker', more: { model?: string; effort?: string } = {}): MessageEntity =>
  ({ type: 'mention', offset: 0, length: 1, target, target_kind: kind, ...more });
const msg = (targets: string[]) => ({ type: 'user_message', entities: targets.map((t) => mention(t)) }) as unknown as UserMessage;

it('穷举开头与插话的点名：开头那件活的归属不会被插话改写', () => {
  const who = ['A', 'B', 'C'];
  const sets = [[], ['A'], ['B'], ['C'], ['A', 'B'], ['B', 'C']];
  let kept = 0; let untouched = 0;
  const n = everyOne(product(sets, sets, sets, [undefined, ...who]), ([first, later, last, filled]) => {
    const before = [msg(first)];
    const after = [msg(first), msg(later), msg(last)];
    // 开头点了唯一的 A，元也在办 A 的那件：插话点谁都还是 A。
    if (first.length === 1 && filled === first[0]) { expect(pinTarget(after, 'worker', filled)).toBe(filled); kept++; }
    // 开头没点名、元自己定了人：插话里的 @ 不能抢。
    if (!first.length && filled !== undefined) { expect(pinTarget(after, 'worker', filled)).toBe(filled); untouched++; }
    // 开头只点了一个，插话之前元填错也归它。
    if (first.length === 1) expect(pinTarget(before, 'worker', filled)).toBe(first[0]);
  });
  expect(n).toBe(sets.length ** 3 * 4);
  expect(Math.min(kept, untouched)).toBeGreaterThan(50);
});

it('同一工人点过几次型号档位：照元正在办的那次，插话不改插话前那件', async () => {
  const spec = (d: Draw) => ({ model: d.pick(['m1', 'm2']), effort: d.pick(['low', 'high']) });
  let same = 0;
  await forAll((d) => ({ first: spec(d), later: d.list(spec, 1, 3) }), ({ first, later }) => {
    const said = [first, ...later].map((s) => ({ type: 'user_message', entities: [mention('A', 'worker', s)] }) as unknown as UserMessage);
    expect(pinWorker(said, { worker: 'A', ...first })).toMatchObject({ worker: 'A', ...first });
    if (later.some((l) => l.model !== first.model || l.effort !== first.effort)) same++;
  });
  expect(same).toBeGreaterThan(100);
});

class Played extends ScriptedBrain {
  play!: (input: BrainTurnInput) => Promise<void>;
  steered: { id: string; text: string }[] = [];
  private onSteer: () => void = () => {};
  constructor(id: BrainId) { super(id, () => ''); }
  nextSteer() { return new Promise<void>((r) => { this.onSteer = r; }); }
  override startTurn(input: BrainTurnInput): BrainTurn {
    this.inputs.push(input);
    const done = this.play(input).then((): BrainTurnResult => ({ status: 'finished', text: '收到', lastText: '收到', stopReason: 'stop', usage: zeroUsage(), errorStatus: null, retry: false }));
    return { steer: (id, text) => { this.steered.push({ id, text }); this.onSteer(); }, abort: () => {}, done };
  }
}
type Said = { worker?: { target: string; model?: string; effort?: string } | undefined; bot: boolean; skill: boolean; word: string };

it('任意含指令的话：开头说和中途插话送进模型的文字一样，派出去的人、型号、技能也一样', async () => {
  const seen = { worker: 0, bot: 0, skill: 0, spec: 0 };
  let n = 0;
  const run = async (said: Said, where: 'opening' | 'interjection') => {
    const id = ++n;
    const brain = new Played('codex');
    const workers = testWorkers({ alpha: { adapter: 'claude-agent-acp', executable: process.execPath }, beta: { adapter: 'claude-agent-acp', executable: process.execPath } });
    const f = yuanFixture({ brains: { codex: brain }, ackJudge: null, voiceModel: null, workers });
    f.yuan.chain.setChain(['codex']);
    mkdirSync(join(f.dataDir, 'skills', 'potato'), { recursive: true });
    writeFileSync(join(f.dataDir, 'skills', 'potato', 'SKILL.md'), '---\nname: potato\ndescription: 幽默\n---\n用简短幽默的口吻回答。\n');
    insertBot(f.ledger.db, { name: '文案官', role: '写文案', skills: [], at: new Date().toISOString() });
    const entities = [...(said.skill ? [{ type: 'skill', offset: 0, length: 1, name: 'potato' } as MessageEntity] : []),
      ...(said.worker ? [mention(said.worker.target, 'worker', { ...(said.worker.model && { model: said.worker.model }), ...(said.worker.effort && { effort: said.worker.effort }) })] : []),
      ...(said.bot ? [mention('文案官', 'bot')] : [])];
    const send = (text: string, e?: MessageEntity[]) => acceptInput(f, { source: 'chat', via: 'web', text, ...(e?.length && { entities: e }) });
    let text = ''; let started = false;
    const dispatched: unknown[] = []; let failed: unknown;
    const act = async (input: BrainTurnInput) => {
      const call = (name: string, args: object) => input.tools.find((t) => t.name === name)?.execute(`c${id}-${name}`, args);
      await call('dispatch_task', { title: `活${id}`, goal: '做' });
      if (said.bot) await call('assign_bot', { bot: '文案官', title: `稿${id}`, goal: '写', deliverable: '稿', acceptance: ['通'] });
    };
    brain.play = async (input) => {
      // 专岗接活那一轮也走这个假大脑，不归它演。
      const mine = where === 'opening' ? `${said.word}${id}` : '先看看';
      if (started || !input.pending.some((m) => m.text.includes(mine))) return;
      started = true;
      try {
        await new Promise((r) => setImmediate(r));
        if (where === 'interjection') {
          const steered = brain.nextSteer();
          send(`${said.word}${id}`, entities);
          await steered;
          const s = brain.steered.at(-1) as { id: string; text: string };
          text = s.text;
          input.onEvent({ type: 'message_end', steerId: s.id });
        } else text = input.pending.at(-1)?.text ?? '';
        await act(input);
      } catch (error) { failed = error; }
    };
    if (where === 'opening') send(`${said.word}${id}`, entities); else send('先看看');
    await f.yuan.settled();
    if (failed) throw failed;
    for (const row of f.ledger.db.prepare('SELECT t.mandate, t.brief, a.worker FROM tickets t LEFT JOIN assignments a ON a.ticket_id=t.id WHERE t.title=?').all(`活${id}`) as { mandate: string; brief: string | null; worker: string }[]) {
      const m = JSON.parse(row.mandate) as { model?: string; effort?: string };
      dispatched.push({ worker: row.worker, model: m.model, effort: m.effort, potato: row.brief?.includes('幽默') === true });
    }
    const bots = f.ledger.db.prepare('SELECT b.name FROM tickets t JOIN bots b ON b.id=t.bot_id WHERE t.title=?').pluck().all(`稿${id}`);
    await f.yuan.close();
    return { text: text.replace(`${said.word}${id}`, said.word).replaceAll(f.dataDir, '数据目录'), dispatched, bots };
  };
  await forAll((d): Said => ({
    worker: d.bool() ? { target: d.pick(['alpha', 'beta']), ...(d.bool() && { model: 'm1' }), ...(d.bool() && { effort: 'high' }) } : undefined,
    bot: d.bool(), skill: d.bool(), word: d.pick(['改一下', '看看这个']),
  }), async (said) => {
    const opening = await run(said, 'opening');
    const later = await run(said, 'interjection');
    expect(later).toEqual(opening);
    if (said.worker) {
      expect(later.text).toContain(`点名工人「${said.worker.target}」`);
      expect(later.dispatched).toMatchObject([{ worker: said.worker.target, ...(said.worker.model && { model: 'm1' }) }]);
      seen.worker++;
      if (said.worker.model) seen.spec++;
    }
    if (said.bot) { expect(later.text).toContain('点名专岗「文案官」'); expect(later.bots).toEqual(['文案官']); seen.bot++; }
    if (said.skill) { expect(later.text).toContain('用简短幽默的口吻回答。'); seen.skill++; }
  }, { runs: 8 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(1);
});
