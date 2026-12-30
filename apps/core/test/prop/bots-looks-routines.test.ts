import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { Routines } from '../../src/bots/routines.ts';
import { Bots, type BotsDeps } from '../../src/bots/service.ts';
import { insertBot, liveBots } from '../../src/bots/store.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { explore, forAll } from './kit.ts';

const opened: Ledger[] = [];
afterAll(() => opened.forEach((l) => l.close()));
function rig() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-botp-'));
  const ledger = new Ledger(dataDir); opened.push(ledger);
  const bots = new Bots({ ledger, dataDir, emit: () => {}, stop: async () => {}, model: async () => '[]', workers: { workers: {} } } as unknown as BotsDeps);
  return { ledger, bots };
}
const at = '2026-01-01T00:00:00.000Z';
const make = (ledger: Ledger, name: string) => insertBot(ledger.db, { name, role: name, skills: [], at });

it('不超过可发头像数且没人退役时头像两两不同', () => {
  const { ledger } = rig();
  for (let i = 0; i < 10; i++) make(ledger, `岗${i}`);
  const looks = liveBots(ledger.db).map((b) => JSON.stringify(b.look));
  expect(looks).toHaveLength(10);
  expect(new Set(looks).size).toBe(10);
});

it('在岗专岗的头像两两不同', async () => {
  const { ledger, bots } = rig();
  const x = make(ledger, '甲');
  expect(await bots.retire(x.id)).toBeUndefined();
  make(ledger, '乙');
  expect(bots.restore(x.id)).toBeUndefined();
  const [a, b] = liveBots(ledger.db).map((bot) => bot.look);
  expect(a).not.toEqual(b);
});

it('任意新建、归档、放回：在岗的两两不同，原来在岗的脸不变，放回时没撞的也不换', async () => {
  let restored = 0; let swapped = 0; let kept = 0;
  await forAll((d) => d.list((x) => ({ op: x.pick(['new', 'new', 'retire', 'restore', 'restore'] as const), at: x.int(0, 9) }), 3, 14), async (ops) => {
    const { ledger, bots } = rig();
    let n = 0; const gone: { id: string; look: string }[] = [];
    const worn = () => new Map(liveBots(ledger.db).map((b) => [b.id, JSON.stringify(b.look)]));
    for (const o of ops) {
      const before = worn(); const ids = [...before.keys()];
      if (o.op === 'new') { if (ids.length >= 10) continue; make(ledger, `岗${n++}`); }
      else if (o.op === 'retire') {
        const id = ids[o.at % (ids.length || 1)];
        if (!id) continue;
        expect(await bots.retire(id)).toBeUndefined();
        gone.push({ id, look: before.get(id) as string });
      } else {
        const [back] = gone.length && ids.length < 10 ? gone.splice(o.at % gone.length, 1) : [];
        if (!back) continue;
        expect(bots.restore(back.id)).toBeUndefined();
        const clash = [...before.values()].includes(back.look);
        if (clash) { expect(worn().get(back.id)).not.toBe(back.look); swapped++; } else { expect(worn().get(back.id)).toBe(back.look); kept++; }
        restored++;
      }
      const after = worn();
      for (const [id, look] of before) if (after.has(id)) expect(after.get(id)).toBe(look);
      expect(new Set(after.values()).size).toBe(after.size);
      expect([...after.values()]).not.toContain('null');
    }
  }, { runs: 80 });
  for (const count of [restored, swapped, kept]) expect(count).toBeGreaterThan(10);
});

it('每个专岗至多一条未定的定时提议且加上了的恰好带日程', () => {
  const { ledger } = rig();
  const { db } = ledger;
  const bots = [make(ledger, '甲'), make(ledger, '乙')];
  const routines = new Routines({ ledger, timezone: 'Asia/Shanghai', scheduler: { changed: () => {} }, accept: () => ({ event_id: 'inb-t' }), emit: () => {}, now: () => new Date(at) });
  const open = (bot: string) => db.prepare("SELECT id FROM bot_routines WHERE bot_id=? AND state='open'").pluck().get(bot) as string;
  const latest = () => db.prepare('SELECT id FROM bot_routines ORDER BY rowid DESC LIMIT 1').pluck().get() as string;
  const first = () => db.prepare('SELECT id FROM bot_routines ORDER BY rowid LIMIT 1').pluck().get() as string;
  const must = (r: unknown) => { if (r && typeof r === 'object' && 'error' in r) throw new Error('不让做'); };
  const ops: Record<string, () => void> = {};
  bots.forEach((bot, i) => {
    for (const name of ['日报', '周报']) ops[`提${i}${name}`] = () => must(routines.propose(bot.id, { name, cron: '0 9 * * *', prompt: '做' }));
    ops[`加${i}`] = () => must(routines.add(open(bot.id)));
    ops[`跑${i}`] = () => must(routines.try(open(bot.id)));
    ops[`不用${i}`] = () => must(routines.reject(open(bot.id)));
  });
  ops.加最早 = () => must(routines.add(first()));
  ops.不用最新 = () => must(routines.reject(latest()));
  let added = 0;
  const r = explore(db, {
    ops, depth: 4,
    key: () => JSON.stringify([db.prepare('SELECT bot_id,name,state,schedule_id IS NOT NULL s,trial_inbound_id t FROM bot_routines ORDER BY rowid').all(), db.prepare('SELECT name FROM schedules ORDER BY rowid').all()]),
    invariant: () => {
      expect(db.prepare("SELECT bot_id FROM bot_routines WHERE state='open' GROUP BY bot_id HAVING count(*)>1").all()).toEqual([]);
      expect(db.prepare("SELECT id FROM bot_routines WHERE (state='added')<>(schedule_id IS NOT NULL)").all()).toEqual([]);
      if (db.prepare("SELECT 1 FROM bot_routines WHERE state='added'").get()) added++;
    },
  });
  expect(added).toBeGreaterThan(20);
  expect(r).toEqual({ states: expect.any(Number), steps: expect.any(Number) });
  expect(r.states).toBeGreaterThan(200);
  process.stdout.write(`routines ${JSON.stringify(r)}\n`);
});
