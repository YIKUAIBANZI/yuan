import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { Ledger } from '../../src/ledger/db.ts';
import { applyJot, type JotWrite } from '../../src/recents/jot.ts';
import { everyOne, product } from './kit.ts';

const TZ = 'Asia/Shanghai';
const t0 = Date.parse('2026-12-02T08:00:00+08:00');
const HOUR = 3_600_000;
const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-prop-undo-')));
afterAll(() => ledger.close());

const RING = { none: null, near: new Date(t0 + 2 * HOUR), far: new Date(t0 + 50 * HOUR) } as const;
const WHEN = ['none', 'near', 'far'] as const;

test('任意状态的待办，办完或放弃后立刻撤销，先别催、跟进日、截止和没过点的提醒原样回来', () => {
  let revived = 0; let paused = 0; let reviewed = 0; let expired = 0;
  const domain = product(['active', 'review', 'paused'] as const, [false, true], ['done', 'dropped'] as const, WHEN, WHEN, [1, 3 * HOUR]);
  const n = everyOne(domain, ([state, dated, how, main, own, gap]) => {
    ledger.db.exec('SAVEPOINT one');
    try {
      let ms = t0;
      const jot = (a: JotWrite, at = (ms += 1000)) => {
        const r = applyJot(ledger, a, { srcEventIds: [], timezone: TZ, now: new Date(at), manual: true });
        if (typeof r === 'string') throw new Error(r);
        return r.id;
      };
      const ring = RING[main];
      const id = jot({ op: 'add', kind: 'todo', text: '交稿', ...(dated && { due_on: '2026-12-09' }), ...(ring && { notify_at: ring }) });
      const other = RING[own];
      // 错开一分钟：同一时刻只会有一条提醒。
      if (other) jot({ op: 'remind', id, text: '先打印', notify_at: new Date(+other + 60_000) });
      if (state === 'paused') jot({ op: 'update', id, paused: true });
      if (state === 'review') jot({ op: 'update', id, review_on: '2026-12-07' });
      const row = () => ledger.db.prepare('SELECT kind,status,goal,due_on,review_on,paused FROM recents WHERE id=?').get(id);
      const rings = () => (ledger.db.prepare('SELECT prompt,next_at FROM schedules WHERE recent_id=? AND enabled=1 AND deleted_at IS NULL ORDER BY next_at').all(id) as { prompt: string; next_at: string }[]);
      const before = row(); const rung = rings();
      expect(rung).toHaveLength([ring, other].filter(Boolean).length);
      const closedAt = (ms += 1000);
      jot({ op: 'close', id, how }, closedAt);
      expect(rings()).toEqual([]);
      jot({ op: 'restore', id, undo: true }, closedAt + gap);
      expect(row()).toEqual(before);
      const still = rung.filter((r) => Date.parse(r.next_at) > closedAt + gap);
      expect(rings()).toEqual(still);
      revived += still.length; expired += rung.length - still.length;
      if (state === 'paused') paused++;
      if (state === 'review') reviewed++;
    } finally { ledger.db.exec('ROLLBACK TO one'); ledger.db.exec('RELEASE one'); }
  });
  expect(n).toBe(216);
  expect(revived).toBeGreaterThan(100);
  expect(expired).toBeGreaterThan(30);
  expect([paused, reviewed]).toEqual([72, 72]);
});
