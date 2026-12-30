import { expect, it } from 'vitest';
import { botTicket, settleTicket, type TicketEnd } from '../../src/bots/assign.ts';
import { insertBot } from '../../src/bots/store.ts';
import { StepLog, openTurn } from '../../src/agent/turns.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { createGate } from '../fakes/fake-llm.ts';
import { explore, forAll, type Draw } from './kit.ts';

it('随机插话停下收尾之后每条来话至多归一条回复且回复和发送对得上账', async () => {
  const gen = (d: Draw) => d.list(() => d.pick(['say', 'say', 'stop', 'release', 'kick', 'yield'] as const), 2, 9);
  let answered = 0; let stopped = 0;
  await forAll(gen, async (ops) => {
    const f = yuanFixture();
    const gates: ReturnType<typeof createGate>[] = [];
    const release = () => gates.splice(0).forEach((g) => g.release());
    for (let i = 0; i < 12; i++) { const gate = createGate(); gates.push(gate); f.fake.plan.push({ gate, text: `答${i}` }); }
    const all = [...gates]; let n = 0;
    for (const op of ops) {
      if (op === 'say') f.say(`话${n++}`, 'telegram');
      else if (op === 'stop') { const done = f.yuan.stop('telegram'); all.forEach((g) => g.release()); await done; }
      else if (op === 'release') release();
      else if (op === 'kick') f.yuan.kick();
      else await new Promise((r) => setTimeout(r, 5));
      // 真实里两件事不会落在同一个同步节拍上。
      await new Promise((r) => setImmediate(r));
    }
    all.forEach((g) => g.release());
    await f.yuan.settled();
    const replies = f.replies() as { turn_id: string; inbound_ids: string[] }[];
    const covered = replies.flatMap((r) => r.inbound_ids);
    expect(new Set(covered).size).toBe(covered.length);
    const rows = f.ledger.db.prepare("SELECT id,processed FROM inbound WHERE source='chat'").all() as { id: string; processed: number }[];
    for (const row of rows) expect([row.processed, covered.includes(row.id)]).toEqual([1, true]);
    expect(f.turns().filter((t) => t.status === 'running')).toEqual([]);
    expect(f.ledger.db.prepare('SELECT turn_id FROM replies').pluck().all().sort()).toEqual(replies.map((r) => r.turn_id).sort());
    expect(f.sends().map((s) => s.op).filter((op) => op.startsWith('send:')).sort()).toEqual(replies.map((r) => `send:${r.turn_id}`).sort());
    answered += rows.length; stopped += f.turns().filter((t) => t.status === 'stopped').length;
    await f.yuan.close();
  }, { runs: 14 });
  expect(answered).toBeGreaterThan(20);
  expect(stopped).toBeGreaterThan(0);
});

it('同一轮反复重开步骤号仍严格递增不重复', async () => {
  const f = yuanFixture();
  let turn = 0; let reopened = 0;
  await forAll((d: Draw) => d.list(() => d.pick(['reopen', 'start', 'end', 'fail'] as const), 0, 14), (ops) => {
    const id = `turn-s${turn++}`;
    openTurn(f.ledger, { id, via: 'web', source: 'chat', at: new Date().toISOString() });
    const make = () => new StepLog(f.ledger, id, () => {}, { ticketTitle: () => undefined }, () => new Date());
    let log = make(); let n = 0; const seen: number[] = [];
    for (const op of ops) {
      if (op === 'reopen') { log.failOpen(); log = make(); reopened++; }
      else if (op === 'start') { log.start(`c${n++}`, 'read', {}); seen.push(f.ledger.db.prepare('SELECT seq FROM agent_steps WHERE turn_id=? ORDER BY rowid DESC LIMIT 1').pluck().get(id) as number); }
      else if (op === 'end') log.end(`c${n - 1}`, 'read', undefined, false);
      else log.failOpen();
    }
    expect(seen).toEqual(seen.map((_, i) => i + 1));
  }, { runs: 150 });
  expect(reopened).toBeGreaterThan(100);
});

it('专岗票一旦结束迟到的收尾不再改它', () => {
  const f = yuanFixture();
  const { db } = f.ledger;
  const bot = insertBot(db, { name: '记账', role: '记账', skills: [], at: new Date().toISOString() });
  db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,bot_id,created_at,updated_at) VALUES ('k','t','g','running',?,?,'x','x')")
    .run(JSON.stringify({ deliverable: 'd', acceptance: ['a'], thread_id: 'thr-main', src_event_ids: [] }), bot.id);
  expect(botTicket(f.ledger, 'k')).toBeDefined();
  const ends: Record<string, TicketEnd> = { 交付: { kind: 'result', text: '好了', files: [] }, 没成: { kind: 'failed', text: '不行' }, 提问: { kind: 'question', text: '哪个' } };
  const row = () => db.prepare("SELECT status,outcome FROM tickets WHERE id='k'").get() as { status: string; outcome: string | null };
  let first: string | undefined; let after = 0;
  const r = explore(db, {
    ops: Object.fromEntries(Object.entries(ends).map(([name, end]) => [name, () => {
      const before = row(); const moved = settleTicket(f.ledger, 'k', end);
      if (before.status === 'ended') { after++; expect([moved, row()]).toEqual([false, before]); }
    }])),
    depth: 4, key: () => JSON.stringify([row(), db.prepare('SELECT id FROM inbound ORDER BY rowid').pluck().all()]),
    invariant: () => { first ??= row().status; }, allowThrow: () => false,
  });
  expect(after).toBeGreaterThan(0);
  process.stdout.write(`settle ${JSON.stringify(r)} after=${after}\n`);
});
