import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test, vi } from 'vitest';
import { acceptInput } from '../../src/agent/input.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { applyJot, type JotWrite } from '../../src/recents/jot.ts';
import { recordMention, reportBlock } from '../../src/recents/review.ts';
import { liveRecents } from '../../src/recents/store.ts';
import { startScheduler } from '../../src/scheduler/scheduler.ts';
import { seedFactory } from '../../src/scheduler/store.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { everyOne, forAll, product, type Draw } from './kit.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const TZ = 'Asia/Shanghai';
const DAY = 86_400_000;
const t0 = Date.parse('2026-12-10T08:00:00+08:00');
const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-prop-followup-')));
afterAll(() => ledger.close());
const rolledBack = (run: () => void) => { ledger.db.exec('SAVEPOINT one'); try { run(); } finally { ledger.db.exec('ROLLBACK TO one'); ledger.db.exec('RELEASE one'); } };
const jot = (a: JotWrite, ms = t0, tz = TZ) => applyJot(ledger, a, { srcEventIds: [], timezone: tz, now: new Date(ms), manual: true }) as { id: string };
const dayOf = (ms: number, tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
const plus = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

const items = (d: Draw) => d.list(() => ({ todo: d.bool(), offset: d.int(-3, 3), dated: d.bool() }), 1, 6);
const marks = () => ledger.db.prepare('SELECT text, mentions, asked_at FROM recents ORDER BY rowid').all() as { text: string; mentions: number; asked_at: string | null }[];

test('任意早晚报序列：展示了哪件就记哪件，每天至多记一件，记过当天不再问', async () => {
  let shownTodo = 0; let shownTrip = 0; let quiet = 0;
  await forAll((d) => ({ items: items(d), gaps: d.list(() => ({ hours: d.int(1, 40), report: d.pick(['morning', 'evening'] as const) }), 1, 8) }), ({ items: list, gaps }) => rolledBack(() => {
    for (const [i, it] of list.entries()) {
      const date = plus('2026-12-10', it.offset);
      if (it.todo) jot({ op: 'add', kind: 'todo', text: `待办${i}号`, ...(it.dated && { due_on: date }) });
      else jot({ op: 'add', kind: 'context', text: `行程${i}号`, date });
    }
    let ms = t0; const done = new Set<string>();
    for (const g of gaps) {
      ms += g.hours * 3_600_000;
      const block = reportBlock(ledger, TZ, new Date(ms), g.report);
      const follow = block.slice(block.search(/可跟进的事|没有可主动跟进/));
      const shown = /(待办|行程)\d号/.exec(follow)?.[0];
      const before = marks();
      recordMention(ledger, new Date(ms));
      const changed = marks().filter((r, i) => r.mentions !== before[i]?.mentions || r.asked_at !== before[i]?.asked_at).map((r) => r.text);
      expect(changed).toEqual(shown ? [shown] : []);
      const day = dayOf(ms, TZ);
      if (done.has(day)) { expect(shown).toBeUndefined(); quiet++; }
      if (shown) { done.add(day); if (shown.startsWith('待办')) shownTodo++; else shownTrip++; }
    }
  }), { runs: 200 });
  expect(shownTodo).toBeGreaterThan(50);
  expect(shownTrip).toBeGreaterThan(50);
  expect(quiet).toBeGreaterThan(50);
});

test('元换任何说法发出晨报，那件待办都记一次问过', async () => {
  const replies = ['稿子写得怎么样了？', '早，今天挺忙的。', 'How is it going?'];
  let checked = 0;
  for (const reply of replies) {
    const now = new Date(t0 + 6 * 60_000);
    const f = yuanFixture({ now: () => now });
    seedFactory(f.ledger, TZ, new Date(t0));
    applyJot(f.ledger, { op: 'add', kind: 'todo', text: '交设计稿', due_on: '2026-12-10' }, { srcEventIds: ['in-1'], timezone: TZ, now: new Date(t0) });
    f.fake.plan.push({ text: reply });
    const scheduler = startScheduler({ ledger: f.ledger, config: f.config, hub: { publish: () => {} }, now: () => +now, yuan: f.yuan, accept: (input) => acceptInput(f, input) });
    try {
      await f.yuan.settled();
      expect(f.replies()).toHaveLength(1);
      expect(liveRecents(f.ledger).map((r) => r.mentions)).toEqual([1]);
      checked++;
    } finally { scheduler.stop(); }
  }
  expect(checked).toBe(3);
});

const ZONES = ['Asia/Shanghai', 'Asia/Kolkata', 'Pacific/Kiritimati', 'Pacific/Pago_Pago'] as const;
function agendaLaw(tz: string, ms: number, report: 'morning' | 'evening', trips: { start: number; len: number | null; closed: boolean }[]) {
  let covering = 0;
  rolledBack(() => {
    const today = dayOf(ms, tz);
    const target = report === 'morning' ? today : plus(today, 1);
    const want: string[] = []; const all: string[] = [];
    for (const [i, t] of trips.entries()) {
      const date = plus(today, t.start); const until = t.len === null ? undefined : plus(date, t.len);
      const name = `行程${i}号`; all.push(name);
      const id = jot({ op: 'add', text: name, date, ...(until && { until }) }, ms, tz).id;
      if (t.closed) jot({ op: 'close', id, how: 'dropped' }, ms, tz);
      else if (date <= target && (until ?? date) >= target) want.push(name);
    }
    const block = reportBlock(ledger, tz, new Date(ms), report);
    const agenda = block.slice(0, block.search(/可跟进的事|没有可主动跟进/));
    expect(all.filter((name) => agenda.includes(name)).sort()).toEqual(want.sort());
    covering = want.length;
  });
  return covering;
}

test('任意时区和时刻，覆盖今天（早报）或明天（晚报）的行程一件不落地在报告里', async () => {
  let covered = 0;
  await forAll((d) => ({
    tz: d.pick(ZONES), ms: t0 + d.int(0, 60 * 24 * 40) * 60_000, report: d.pick(['morning', 'evening'] as const),
    trips: d.list(() => ({ start: d.int(-4, 3), len: d.bool() ? d.int(0, 4) : null, closed: d.pick([false, false, false, true]) }), 1, 6),
  }), ({ tz, ms, report, trips }) => { covered += agendaLaw(tz, ms, report, trips); }, { runs: 200 });
  expect(covered).toBeGreaterThan(100);
});

test('换夏令时的前一夜快十二点发晚报，带的仍是明天的行程（纽约 2027-03-13 23:30）', () => {
  const n = everyOne(product([22, 23], [0, 30]), ([hour, minute]) => {
    agendaLaw('America/New_York', Date.parse(`2027-03-13T${hour}:${minute || '00'}:00-05:00`), 'evening', [{ start: 1, len: null, closed: false }]);
  });
  expect(n).toBe(4);
});
