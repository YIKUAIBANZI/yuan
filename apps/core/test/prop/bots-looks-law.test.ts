import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { dealLooks, insertBot, liveBots, setStatus, updateBot } from '../../src/bots/store.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { explore, forAll } from './kit.ts';

const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-prop-looks-')));
const db = ledger.db;
afterAll(() => ledger.close());
const at = '2026-01-01T00:00:00.000Z';
// 能发出去的头像有十种。
const SPARE = 10;
// 名字里带「视频」「codex」「邮件」的有画定的样子，另几个没有。
const NAMES = ['视频', '视频二号', 'codex', '邮件', '记账', '查资料', '选题', '运营'];
const worn = () => liveBots(db).map(b => [b.id, JSON.stringify(b.look)] as const);
/** 一步之后：原来在岗、现在还在岗的脸没变；刚到岗的发到了和在岗的都不一样的。 */
function step(op: () => void) {
  const before = new Map(worn());
  op();
  const after = worn();
  for (const [id, look] of after) if (before.has(id) && before.get(id) !== 'null') expect(look).toBe(before.get(id));
  const fresh = after.filter(([id]) => !before.has(id));
  for (const [id, look] of fresh) {
    expect(look).not.toBe('null');
    if (after.length <= SPARE) expect(after.filter(([other, l]) => other !== id && l === look)).toEqual([]);
  }
}
const distinct = () => { const looks = worn().map(([, l]) => l); if (looks.length <= SPARE) expect(new Set(looks).size).toBe(looks.length); };

it('任意建、改名、退役、重启补发的先后，发出的头像不变，新到岗的不撞在岗的', async () => {
  let created = 0; let upgraded = 0; let full = 0; let retired = 0;
  await forAll(d => d.list(() => ({ op: d.pick(['new', 'new', 'new', 'rename', 'retire', 'upgrade'] as const), name: d.pick(NAMES), at: d.int(0, 20) }), 1, 22), ops => {
    db.exec('SAVEPOINT run');
    try {
      for (const o of ops) {
        const live = liveBots(db);
        const one = live.length ? live[o.at % live.length] : undefined;
        if (o.op === 'new') { step(() => { insertBot(db, { name: `${o.name}${created}`, role: 'r', skills: [], at }); }); created++; }
        else if (o.op === 'rename' && one) step(() => updateBot(db, one.id, { name: o.name }));
        else if (o.op === 'retire' && one) { step(() => setStatus(db, one.id, 'retired', at)); retired++; }
        else if (o.op === 'upgrade') {
          // 升级前的旧账本：一个都没发过头像，启动时补。
          db.prepare('UPDATE bots SET look = NULL').run();
          step(() => dealLooks(db));
          distinct(); upgraded++;
        }
        if (liveBots(db).length >= SPARE) full++;
      }
    } finally { db.exec('ROLLBACK TO run'); db.exec('RELEASE run'); }
  }, { runs: 150 });
  expect(created).toBeGreaterThan(500);
  expect(retired).toBeGreaterThan(100);
  expect(upgraded).toBeGreaterThan(100);
  expect(full).toBeGreaterThan(20);
});

it('只建和退役时，在岗不超过十个就两两不同', () => {
  const eldest = () => liveBots(db)[0];
  const got = explore(db, {
    depth: 10,
    ops: {
      建画定的: () => { if (liveBots(db).length >= SPARE) throw new Error('满'); insertBot(db, { name: '视频', role: 'r', skills: [], at }); },
      建普通的: () => { if (liveBots(db).length >= SPARE) throw new Error('满'); insertBot(db, { name: '记账', role: 'r', skills: [], at }); },
      退最早的: () => { const b = eldest(); if (!b) throw new Error('空'); setStatus(db, b.id, 'retired', at); },
    },
    key: () => liveBots(db).map(b => `${b.name}:${JSON.stringify(b.look)}`).join('|'),
    invariant: distinct,
  });
  expect(got.states).toBeGreaterThan(300);
});
