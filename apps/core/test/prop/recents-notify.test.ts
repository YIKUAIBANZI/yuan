import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterAll, expect, test } from 'vitest';
import { mountSchedules } from '../../src/http/schedules.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { applyJot, type JotWrite } from '../../src/recents/jot.ts';
import { notify } from '../../src/recents/notifications.ts';
import { deleteSchedule, updateSchedule } from '../../src/scheduler/store.ts';
import { explore } from './kit.ts';

const TZ = 'Asia/Shanghai';
let ms = Date.parse('2026-12-02T08:00:00+08:00');
const tick = () => new Date((ms += 1000));
const AT = [new Date('2026-12-05T15:00:00+08:00'), new Date('2026-12-06T15:00:00+08:00')] as const;
const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-prop-notify-')));
afterAll(() => ledger.close());
const jot = (a: JotWrite) => applyJot(ledger, a, { srcEventIds: [], timezone: TZ, now: tick(), manual: true });
const todo = (jot({ op: 'add', text: '交房租', kind: 'todo' }) as { id: string }).id;

type Row = { id: string; at: string; enabled: number; deleted_at: string | null; next_at: string | null };
const rows = () => ledger.db.prepare("SELECT id,at,enabled,deleted_at,next_at FROM schedules WHERE purpose='reminder' ORDER BY rowid").all() as Row[];
const status = () => (ledger.db.prepare('SELECT status FROM recents WHERE id=?').get(todo) as { status: string }).status;
const rings = () => rows().filter((r) => r.enabled && !r.deleted_at && r.next_at).map((r) => r.at).sort();
const key = () => `${status()}|${rows().map((r) => `${r.at}:${r.enabled}:${r.deleted_at ? 1 : 0}`).sort().join(',')}`;
const firstLive = (at: Date) => rows().find((r) => r.at === at.toISOString() && !r.deleted_at);
const need = <T>(v: T | undefined): T => { if (v === undefined) throw new Error('这一步做不了'); return v; };

const ops = {
  设早的: () => { notify(ledger, '交房租', AT[0], tick(), todo, []); },
  设晚的: () => { notify(ledger, '交房租', AT[1], tick(), todo, []); },
  取消早的: () => { jot({ op: 'cancel', id: need(firstLive(AT[0])).id }); },
  删掉晚的: () => { deleteSchedule(ledger, need(firstLive(AT[1])).id, tick()); },
  办完: () => { if (typeof jot({ op: 'close', id: todo, how: 'done' }) === 'string') throw new Error('关不了'); },
  撤销: () => { if (status() === 'live') throw new Error('没关'); jot({ op: 'restore', id: todo, undo: true }); },
};
const pause = { 停用早的: () => { updateSchedule(ledger, need(firstLive(AT[0])).id, { enabled: false }, tick()); } };

/** 在当前状态上关掉再撤销，会响的提醒应当原样。 */
function undoRestores(): number {
  if (status() !== 'live') return 0;
  ledger.db.exec('SAVEPOINT undo');
  try {
    const before = rings();
    jot({ op: 'close', id: todo, how: 'done' });
    expect(rings()).toEqual([]);
    jot({ op: 'restore', id: todo, undo: true });
    expect(rings()).toEqual(before);
    return 1;
  } finally { ledger.db.exec('ROLLBACK TO undo'); ledger.db.exec('RELEASE undo'); }
}

test('撤销关闭只放回那次撤下的提醒，取消过和删过的不复活', () => {
  let checked = 0;
  const seen = explore(ledger.db, { ops, key, depth: 5, invariant: () => { checked += undoRestores(); } });
  expect(seen.states).toBeGreaterThan(15);
  expect(checked).toBeGreaterThan(10);
});

test.fails('停用着的提醒，办完再撤销之后仍是停用的', () => {
  explore(ledger.db, { ops: { ...ops, ...pause }, key, depth: 2, invariant: () => { undoRestores(); } });
});

test('每次设提醒返回的那一条到点都会响', () => {
  explore(ledger.db, {
    ops: { ...ops, ...pause }, key, depth: 3,
    invariant: () => {
      if (status() !== 'live') return;
      ledger.db.exec('SAVEPOINT ask');
      try {
        const id = notify(ledger, '交房租', AT[0], tick(), todo, []);
        expect(rows().find((r) => r.id === id)).toMatchObject({ enabled: 1, deleted_at: null, next_at: AT[0].toISOString() });
      } finally { ledger.db.exec('ROLLBACK TO ask'); ledger.db.exec('RELEASE ask'); }
    },
  });
});

test('看板上停用过的提醒，主人再说一遍同样的提醒会重新响', async () => {
  const app = new Hono();
  mountSchedules(app, { ledger, timezone: TZ, scheduler: { changed() {}, runNow() {}, stop() {} } });
  const at = new Date(Date.now() + 86_400_000);
  const id = notify(ledger, '喝水', at, new Date(), null, ['said']);
  const res = await app.request(`/api/schedules/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{"enabled":false}' });
  expect(res.status).toBe(200);
  const again = notify(ledger, '喝水', at, new Date(), null, ['said']);
  expect(ledger.db.prepare('SELECT enabled FROM schedules WHERE id=?').get(again)).toEqual({ enabled: 1 });
});

test('停用着的提醒，改这件待办而不提时间时仍是停用的', () => {
  ledger.db.exec('SAVEPOINT quiet');
  try {
    notify(ledger, '交房租', AT[0], tick(), todo, []);
    const id = need(firstLive(AT[0])).id;
    updateSchedule(ledger, id, { enabled: false }, tick());
    const mine = () => ledger.db.prepare('SELECT id,enabled FROM schedules WHERE recent_id=? AND deleted_at IS NULL').all(todo);
    for (const change of [{ text: '交房租和水费' }, { goal: '交清' }, { due_on: '2026-12-08' }, { paused: true }, { topic: '房子' }]) {
      jot({ op: 'update', id: todo, ...change });
      expect(mine()).toEqual([{ id, enabled: 0 }]);
    }
  } finally { ledger.db.exec('ROLLBACK TO quiet'); ledger.db.exec('RELEASE quiet'); }
});
