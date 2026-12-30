import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import type { Via } from '@yuan/shared';
import { reconcile } from '../../src/agent/reconcile.ts';
import { attachFile, openTurn, relayTurnId } from '../../src/agent/turns.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { MemoryWriter } from '../../src/memory/writer.ts';
import { forAll, type Draw } from './kit.ts';

type Turn = { via: Via; relay: Via | undefined; files: number; told: number; inLedger: boolean; published: boolean };
const gen = (d: Draw) => d.list((x): Turn => {
  const relay = x.bool() && x.bool() ? x.pick<Via>(['telegram', 'feishu', 'weixin']) : undefined;
  return { via: relay ? 'web' : x.pick<Via>(['web', 'telegram', 'feishu', 'weixin']), relay, files: x.int(0, 2), told: x.int(1, 3), inLedger: x.bool(), published: x.int(0, 3) === 0 };
}, 1, 3);

// 账本只建一次（建库和挂触发器慢），每个现场用完退回去。
const root = mkdtempSync(join(tmpdir(), 'yuan-prop-recon-'));
const ledger = new Ledger(root);
let writes = 0; let crashAt = Infinity; let cases = 0;
ledger.db.function('boom', () => { if (++writes > crashAt) throw new Error('断电'); return 0; });
const tables = ledger.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%'").pluck().all() as string[];
for (const t of tables) for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
  try { ledger.db.exec(`CREATE TEMP TRIGGER boom_${op}_${t} BEFORE ${op} ON ${t} BEGIN SELECT boom(); END`); } catch { /* 全文索引的影子表挂不了触发器，写它们的是别的表的触发器。 */ }
}
afterAll(() => { ledger.close(); rmSync(root, { recursive: true, force: true }); });

/** 崩在发布当中的现场：流水里话都在，账本里只记了一部分。 */
function world(turns: Turn[]) {
  const dir = join(root, `case-${++cases}`); mkdirSync(dir);
  ledger.db.exec('SAVEPOINT world');
  const writer = new MemoryWriter({ dataDir: dir, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const want: { op: string; via: Via; files: string[] }[] = [];
  let n = 0;
  for (const t of turns) {
    const users = Array.from({ length: t.told }, () => writer.user(`问${++n}`, 'thr-main', t.via));
    if (t.inLedger || t.published) for (const u of users) ledger.recordUser(u);
    const turnId = `turn-${users[0]?.event_id}`;
    openTurn(ledger, { id: turnId, via: t.via, source: 'chat', at: new Date().toISOString() });
    const files = Array.from({ length: t.files }, () => { const p = join(dir, `f${++n}.txt`); writeFileSync(p, 'x'); attachFile(ledger, turnId, p, new Date().toISOString()); return p; });
    const ids = users.map((u) => u.event_id);
    const said = writer.assistant('答', turnId, ids, 'thr-main', t.via);
    const relayed = t.relay && writer.assistant('岗：答', relayTurnId(turnId), ids, 'thr-main', t.relay, true);
    // 早就发布完的那些：账本里已经有，重放不该再动。
    if (t.published) { ledger.publish(said); if (relayed) ledger.publish(relayed); continue; }
    const via = t.relay ?? t.via;
    if (via !== 'web') want.push({ op: `send:${turnId}`, via, files });
  }
  // 随机号和落账的钟点每次不同，比的是别的。
  // 线程的最后事件号另算，见下面那条。
  const dump = () => Object.fromEntries(tables.map((t) => [t, (ledger.db.prepare(`SELECT * FROM "${t}"`).all() as Record<string, unknown>[])
    .map((r) => JSON.stringify(Object.entries(r).filter(([k]) => !['id', 'created_at', 'next_at', 'started_at', 'updated_at'].includes(k) && !(t === 'threads' && k === 'last_event_id') || t === 'inbound' && k === 'id').map(([k, v]) => [k, v instanceof Buffer ? '' : v]))).sort()]));
  const sends = () => (ledger.db.prepare("SELECT op_id,payload FROM effects WHERE kind='channel_send'").all() as { op_id: string; payload: string }[])
    .map((r) => { const p = JSON.parse(r.payload) as { via: Via; files: string[] }; return { op: r.op_id, via: p.via, files: p.files }; }).sort((a, b) => a.op.localeCompare(b.op));
  return { dir, want: want.sort((a, b) => a.op.localeCompare(b.op)), dump, sends,
    run: (at = Infinity) => { writes = 0; crashAt = at; try { reconcile(dir, 'mac', ledger); return writes; } finally { crashAt = Infinity; } },
    done: () => { ledger.db.exec('ROLLBACK TO world'); ledger.db.exec('RELEASE world'); rmSync(dir, { recursive: true, force: true }); } };
}

it('任意归档在任意一次写账本时断电：账本要么原样、要么和一遍重放完一样；重启后该发的渠道各一条、文件都在，再跑不变', async () => {
  const seen = { crashed: 0, late: 0, relay: 0, files: 0, published: 0 };
  await forAll((d) => ({ turns: gen(d), at: d.int(0, 1000) }), ({ turns, at }) => {
    const w = world(turns);
    try {
      const before = w.dump();
      // 先量一遍完整重放写几次、写成什么样，再退回去。
      ledger.db.exec('SAVEPOINT full');
      const total = w.run();
      const full = w.dump();
      ledger.db.exec('ROLLBACK TO full'); ledger.db.exec('RELEASE full');
      const k = at % Math.max(total, 1);
      if (total) {
        expect(() => w.run(k)).toThrow('断电');
        expect(w.dump()).toEqual(before);
        seen.crashed++; if (k > total / 2) seen.late++;
      }
      w.run();
      expect(w.dump()).toEqual(full);
      expect(w.sends()).toEqual(w.want);
      w.run();
      expect(w.dump()).toEqual(full);
      if (w.want.length) { if (turns.some((t) => t.relay && !t.published)) seen.relay++; if (w.want.some((s) => s.files.length)) seen.files++; }
      if (turns.some((t) => t.published)) seen.published++;
    } finally { w.done(); }
  }, { runs: 60 });
  expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(5);
});

// 现在就坏着：另署名转到主线的那句还没写进流水就断电，重启只补了看板那句，渠道上什么都收不到。
it.fails('专岗定时结果（看板一句加 telegram 一句）断在两句流水之间，重启后 telegram 也收得到', () => {
  const w = world([]);
  try {
    const user = new MemoryWriter({ dataDir: w.dir, deviceId: 'mac', timezone: 'Asia/Shanghai' });
    const ask = user.user('到点了', 'thr-main', 'schedule:晨间');
    openTurn(ledger, { id: 'turn-s', via: 'web', source: 'schedule', at: new Date().toISOString() });
    user.assistant('岗的结果', 'turn-s', [ask.event_id], 'thr-main', 'web');
    w.run();
    expect(w.sends()).toHaveLength(1);
  } finally { w.done(); }
});

// 现在就坏着：重放先把每句来话再记一遍，发布过的回复又跳过，线程停回主人那句。
it.fails('发布完的一问一答重启后线程的最后时间不往回退', () => {
  const w = world([{ via: 'web', relay: undefined, files: 0, told: 1, inLedger: true, published: true }]);
  try {
    const last = () => ledger.db.prepare("SELECT last_event_id FROM threads WHERE id='thr-main'").pluck().get();
    const before = last();
    w.run();
    expect(last()).toBe(before);
  } finally { w.done(); }
});
