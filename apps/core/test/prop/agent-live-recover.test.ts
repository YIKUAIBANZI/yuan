import { expect, it } from 'vitest';
import { zeroUsage } from '../../src/agent/brain/types.ts';
import type { BrainId, BrainTurn, BrainTurnInput, BrainTurnResult } from '../../src/agent/brain/types.ts';
import { acceptInput } from '../../src/agent/input.ts';
import { reconcile } from '../../src/agent/reconcile.ts';
import { insertBot } from '../../src/bots/store.ts';
import { insertConv } from '../../src/conversations/store.ts';
import { startScheduler } from '../../src/scheduler/scheduler.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { ScriptedBrain } from '../fakes/scripted-brain.ts';
import { waitFor } from '../helpers.ts';
import { forAll } from './kit.ts';

const finished = (text: string): BrainTurnResult => ({ status: 'finished', text, lastText: text, stopReason: 'stop', usage: zeroUsage(), errorStatus: null, retry: false });
/** hang 说这一轮挂着不答：放开或被掐了才完。 */
class Hanging extends ScriptedBrain {
  hang: (input: BrainTurnInput) => boolean = () => true;
  before: (input: BrainTurnInput) => Promise<void> = async () => {};
  readonly held = new Map<string, () => void>();
  constructor(id: BrainId) { super(id, () => ''); }
  override startTurn(input: BrainTurnInput): BrainTurn {
    this.inputs.push(input);
    let aborted = false;
    const done = (async () => {
      await this.before(input);
      if (this.hang(input)) await new Promise<void>((r) => { this.held.set(input.turnId, r); });
      if (aborted) return { ...finished(''), status: 'aborted' as const, stopReason: 'aborted' };
      const text = '好了';
      input.onEvent({ type: 'message_start', role: 'assistant' });
      input.onEvent({ type: 'text', delta: text });
      input.onEvent({ type: 'message_end' });
      return finished(text);
    })();
    return { steer: () => {}, abort: () => { aborted = true; this.held.get(input.turnId)?.(); }, done };
  }
}
const HOUR = 3_600_000;

it('任意时刻叫恢复：本进程在跑的轮还是在跑，没被说成打断', async () => {
  const seen = { recoveredWhileLive: 0, several: 0, stale: 0 };
  await forAll((d) => d.list((x) => x.pick(['main', 'a', 'b', 'release', 'recover', 'recover', 'stale'] as const), 2, 9), async (ops) => {
    const brain = new Hanging('codex');
    const f = yuanFixture({ brains: { codex: brain }, ackJudge: null, voiceModel: null });
    f.yuan.chain.setChain(['codex']);
    const side = Object.fromEntries(['a', 'b'].map((k) => [k, insertConv(f.ledger.db, { kind: 'side', parent: 'main', title: k, at: new Date().toISOString() }).id]));
    const running = () => new Set(f.turns().filter((t) => t.status === 'running').map((t) => t.id));
    let n = 0;
    for (const op of ops) {
      if (op === 'recover') {
        const live = [...brain.held.keys()];
        await f.yuan.recoverInterrupted();
        for (const id of live) expect(running().has(id), id).toBe(true);
        for (const id of live) expect(f.replies().filter((r) => (r as { turn_id: string }).turn_id === id)).toEqual([]);
        if (live.length) seen.recoveredWhileLive++;
        if (live.length > 1) seen.several++;
      } else if (op === 'release') {
        const [id, go] = [...brain.held][0] ?? [];
        if (id && go) { brain.held.delete(id); go(); await waitFor(() => !running().has(id), 1000); }
      } else if (op === 'stale') {
        // 上个进程留下的一轮，夹在中间。
        f.ledger.db.prepare("INSERT INTO turns(id,via,source,status,started_at) VALUES (?, 'web','data','running',?)").run(`turn-old${n++}`, new Date(Date.now() - 2 * HOUR).toISOString());
        seen.stale++;
      } else {
        const before = brain.held.size; const busy = [...brain.held.keys()].length;
        acceptInput(f, { source: 'chat', via: 'web', text: `话${n++}`, ...(op !== 'main' && { conv: side[op] as string }) });
        if (busy < 3) await waitFor(() => brain.held.size > before, 200).catch(() => {});
      }
    }
    brain.hang = () => false;
    for (const go of brain.held.values()) go();
    await f.yuan.settled();
    expect(f.replies().map((r) => (r as { text: string }).text).filter((t) => t !== '好了')).toEqual([]);
    await f.yuan.close();
  }, { runs: 14 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(3);
});

type Origin = 'chat' | 'schedule' | 'bot';
type Crash = 'midway' | 'said' | 'replayed';
it('任意来源的轮在任意断点被打断：恢复之后轮、定时运行记录、专岗票都走到终态', async () => {
  const seen = { schedule: 0, bot: 0, longAgo: 0, justNow: 0, said: 0, replayed: 0 };
  await forAll((d) => ({ origin: d.pick<Origin>(['chat', 'schedule', 'bot']), crash: d.pick<Crash>(['midway', 'midway', 'said', 'replayed']), age: d.pick([0, 2 * HOUR]) }), async ({ origin, crash, age }) => {
    const brain = new Hanging('codex');
    const f = yuanFixture({ brains: { codex: brain }, ackJudge: null, voiceModel: null });
    f.yuan.chain.setChain(['codex']);
    const isFront = (i: BrainTurnInput) => i.tools.some((t) => t.name === 'assign_bot');
    brain.hang = (i) => origin !== 'bot' || !isFront(i);
    brain.before = async (i) => {
      if (origin === 'bot' && isFront(i) && !f.ledger.db.prepare('SELECT 1 FROM tickets').get()) await i.tools.find((t) => t.name === 'assign_bot')?.execute('a', { bot: '记账', title: '对账', goal: '对', deliverable: '清单', acceptance: ['全'] });
    };
    insertBot(f.ledger.db, { name: '记账', role: '记账', skills: [], at: new Date().toISOString() });
    const at = new Date().toISOString();
    f.ledger.db.prepare("INSERT INTO schedules (id,name,kind,cron,prompt,enabled,next_at,created_at,updated_at) VALUES ('sch-x','整理','cron','0 8 * * *','整理',1,?,?,?)").run('2099-01-01T00:00:00.000Z', at, at);
    const schedulerFor = (yuan: typeof f.yuan) => startScheduler({ ledger: f.ledger, config: f.config, hub: { publish: () => {} }, accept: (i) => acceptInput({ writer: f.writer, ledger: f.ledger, yuan }, i), yuan, tickMs: HOUR });
    const first = schedulerFor(f.yuan);
    if (origin === 'schedule') first.runNow('sch-x'); else f.say('派一下');
    await waitFor(() => brain.held.size === 1);
    const [turnId] = [...brain.held.keys()] as [string];
    first.stop();
    await f.yuan.close();
    const row = f.ledger.db.prepare('SELECT conv FROM turns WHERE id=?').get(turnId) as { conv: string | null };
    const inbound = f.ledger.db.prepare('SELECT id FROM inbound WHERE turn_id=?').pluck().all(turnId) as string[];
    f.ledger.db.prepare('UPDATE turns SET started_at=? WHERE id=?').run(new Date(Date.now() - age).toISOString(), turnId);
    // 话已经写进流水、账还没结：一种没来得及重放，一种启动时重放过。
    if (crash !== 'midway') f.writer.assistant('说完了', turnId, inbound, inbound[0]?.startsWith('assign:') ? `thr-${row.conv}` : 'thr-main', 'web', true, undefined, undefined, row.conv ? { conv: row.conv } : {});
    if (crash === 'replayed') reconcile(f.dataDir, f.config.agent.device_id, f.ledger);
    brain.hang = () => false; brain.held.clear();
    const again = f.open();
    const scheduler = schedulerFor(again);
    try {
      await again.recoverInterrupted(); again.kick();
      // settled 只等它叫的那一刻在跑的；恢复会接着叫醒别的轮，所以等到账本上没有在跑的。
      await waitFor(() => !f.ledger.db.prepare("SELECT 1 FROM turns WHERE status='running' UNION SELECT 1 FROM tickets WHERE status<>'ended'").get() && !f.ledger.pending().length); await again.settled();
      expect(f.ledger.db.prepare("SELECT id FROM turns WHERE status='running'").all()).toEqual([]);
      expect(f.ledger.db.prepare("SELECT status FROM schedule_runs WHERE status='running' OR ended_at IS NULL").all()).toEqual([]);
      expect(f.ledger.db.prepare("SELECT status FROM tickets WHERE status<>'ended'").all()).toEqual([]);
      expect(f.ledger.pending()).toEqual([]);
      if (origin === 'schedule') { expect(f.ledger.db.prepare('SELECT COUNT(*) FROM schedule_runs').pluck().get()).toBe(1); seen.schedule++; }
      if (origin === 'bot') { expect(f.ledger.db.prepare('SELECT COUNT(*) FROM tickets').pluck().get()).toBe(1); seen.bot++; }
      if (age) seen.longAgo++; else seen.justNow++;
      if (crash === 'said') seen.said++;
      if (crash === 'replayed') seen.replayed++;
    } finally { scheduler.stop(); await again.close(); }
  }, { runs: 22 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(1);
});
