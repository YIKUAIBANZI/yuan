import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { Ledger } from '../../src/ledger/db.ts';
import { applyJot, type JotWrite } from '../../src/recents/jot.ts';
import { liveRecent, recentsBlock, sweepRecents } from '../../src/recents/store.ts';
import { everyOne, forAll, product } from './kit.ts';

const TZ = 'Asia/Shanghai';
const DAY = 86_400_000;
const t0 = Date.parse('2026-12-02T08:00:00+08:00');
const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-prop-life-')));
afterAll(() => ledger.close());
const jot = (a: JotWrite, ms: number) => applyJot(ledger, a, { srcEventIds: [], timezone: TZ, now: new Date(ms), manual: true }) as { id: string };
const rolledBack = async <T>(run: () => T): Promise<T> => {
  ledger.db.exec('SAVEPOINT one');
  try { return await run(); } finally { ledger.db.exec('ROLLBACK TO one'); ledger.db.exec('RELEASE one'); }
};
const expiresAt = (id: string) => (ledger.db.prepare('SELECT expires_at FROM recents WHERE id=?').get(id) as { expires_at: string }).expires_at;

test('改一条记事而没说保留几天，它的到期时间不会提前', async () => {
  let checked = 0;
  await forAll((d) => ({ keep: d.int(1, 60), after: d.int(0, 59), what: d.pick(['text', 'topic'] as const) }), async ({ keep, after, what }) => {
    if (after >= keep) return;
    checked++;
    await rolledBack(() => {
      const id = jot({ op: 'add', text: '在看房子', keep_days: keep }, t0).id;
      const before = expiresAt(id);
      jot({ op: 'update', id, [what]: '看房' }, t0 + after * DAY);
      expect(Date.parse(expiresAt(id))).toBeGreaterThanOrEqual(Date.parse(before));
    });
  }, { runs: 100 });
  expect(checked).toBeGreaterThan(30);
});

const KINDS = ['context', 'idea', 'todo'] as const;
const CLOSED = ['done', 'dropped', 'expired'] as const;

/** 恢复一条关掉的事，再扫一遍过期：它还活着吗，背景里看得见吗。 */
function restored(kind: typeof KINDS[number], status: typeof CLOSED[number], past: boolean, undo: boolean) {
  ledger.db.exec('SAVEPOINT one');
  try {
    const id = jot({ op: 'add', text: '在看房子', kind, keep_days: 14 }, t0).id;
    const now = t0 + (past ? 20 : 1) * DAY;
    ledger.db.prepare('UPDATE recents SET status=?, updated_at=? WHERE id=?').run(status, new Date(t0).toISOString(), id);
    jot({ op: 'restore', id, undo }, now);
    sweepRecents(ledger, new Date(now + 1));
    const row = liveRecent(ledger, id);
    return { live: !!row, seen: row?.kind !== 'context' || !!recentsBlock(ledger, TZ, new Date(now + 1))?.includes(id) };
  } finally { ledger.db.exec('ROLLBACK TO one'); ledger.db.exec('RELEASE one'); }
}

test('没过到期时间的，或者已过期收走的，恢复后都还在且看得见', () => {
  const n = everyOne(product(KINDS, CLOSED, [false, true], [false, true]), ([kind, status, past, undo]) => {
    if (kind === 'context' && past && status !== 'expired') return;
    expect(restored(kind, status, past, undo)).toEqual({ live: true, seen: true });
  });
  expect(n).toBe(36);
});

test.fails('办完或不要了的背景事，过了到期时间再恢复也看得见', () => {
  const n = everyOne(product(['done', 'dropped'] as const, [false, true]), ([status, undo]) => {
    expect(restored('context', status, true, undo)).toEqual({ live: true, seen: true });
  });
  expect(n).toBe(4);
});

test('改几次都一样：明说留几天或改了日子才重算到期，别的改动只会往后', async () => {
  let shortened = 0;
  await forAll((d) => ({ keep: d.int(20, 60), edits: d.list(() => ({ gap: d.int(0, 5), what: d.pick(['text', 'topic', 'keep', 'date', 'same-date'] as const), days: d.int(1, 60) }), 1, 4) }), async ({ keep, edits }) => {
    await rolledBack(() => {
      const id = jot({ op: 'add', text: '在看房子', keep_days: keep }, t0).id;
      let now = t0; let date: string | undefined;
      for (const e of edits) {
        now += e.gap * DAY;
        const before = expiresAt(id);
        const next = new Date(t0 + (e.days + 30) * DAY).toISOString().slice(0, 10);
        const moved = e.what === 'date' && next !== date;
        if (e.what === 'keep') jot({ op: 'update', id, keep_days: e.days }, now);
        else if (e.what === 'date') { jot({ op: 'update', id, date: next }, now); date = next; }
        else if (e.what === 'same-date') jot({ op: 'update', id, text: '看房', ...(date && { date }) }, now);
        else jot({ op: 'update', id, [e.what]: '看房' }, now);
        // 全新记一条同样内容的，应该到期在哪天：明说天数或换了日子时，改过的那条要和它一样。
        const fresh = expiresAt(jot({ op: 'add', text: `对照${now}${e.days}${e.what}`, ...(date && { date }), ...(e.what === 'keep' && { keep_days: e.days }) }, now).id);
        if (e.what === 'keep' || moved) { expect(expiresAt(id)).toBe(fresh); if (Date.parse(fresh) < Date.parse(before)) shortened++; }
        else expect(expiresAt(id)).toBe(Date.parse(before) > Date.parse(fresh) ? before : fresh);
      }
    });
  }, { runs: 100 });
  expect(shortened).toBeGreaterThan(10);
});
