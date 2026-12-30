import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { Ledger } from '../../src/ledger/db.ts';
import { applyJot, type JotWrite } from '../../src/recents/jot.ts';
import { forAll, type Draw } from './kit.ts';

const TZ = 'Asia/Shanghai';
const t0 = Date.parse('2026-12-02T08:00:00+08:00');
const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-prop-rename-')));
afterAll(() => ledger.close());

const GOALS = ['交初稿', '交终稿', '交房租', '订机票'] as const;
const TIMES = [1, 2, 3].map((n) => new Date(t0 + n * 86_400_000));
const gen = (d: Draw) => d.list(() => ({
  op: d.pick(['add', 'text', 'goal', 'both', 'ring', 'own', 'pause', 'due'] as const), which: d.int(0, 1),
  a: d.pick(GOALS), b: d.pick(GOALS), ring: d.bool(), at: d.pick(TIMES),
}), 1, 8);

test('任意一串改名之后，没单独起名的提醒念的是现在的目标，起过名的还是原话', async () => {
  let renamed = 0; let owned = 0; let checked = 0;
  await forAll(gen, (steps) => {
    ledger.db.exec('SAVEPOINT one');
    try {
      let ms = t0;
      const jot = (a: JotWrite) => applyJot(ledger, a, { srcEventIds: [], timezone: TZ, now: new Date(ms += 1000), manual: true }) as { id: string };
      const todos: { id: string; title: string }[] = [];
      const own = new Map<string, string>();
      for (const [i, s] of steps.entries()) {
        const todo = todos[s.which % Math.max(1, todos.length)];
        if (s.op === 'add' || !todo) {
          const id = jot({ op: 'add', kind: 'todo', text: s.a, ...(s.ring && { goal: s.b }), notify_at: s.at }).id;
          todos.push({ id, title: s.ring ? s.b : s.a });
          continue;
        }
        const before = todo.title;
        if (s.op === 'text') { jot({ op: 'update', id: todo.id, text: s.a }); todo.title = s.a; }
        if (s.op === 'goal') { jot({ op: 'update', id: todo.id, goal: s.a, ...(s.ring && { notify_at: s.at }) }); todo.title = s.a; }
        if (s.op === 'both') { jot({ op: 'update', id: todo.id, text: s.b, goal: s.a }); todo.title = s.a; }
        if (s.op === 'ring') jot({ op: 'update', id: todo.id, notify_at: s.at });
        // 同一时刻已有提醒时不会另建，拿回来的是旧的那条。
        if (s.op === 'own') {
          const name = `另外记得带东西${i}`;
          const id = jot({ op: 'remind', id: todo.id, text: name, notify_at: s.at }).id;
          if ((ledger.db.prepare('SELECT prompt FROM schedules WHERE id=?').get(id) as { prompt: string }).prompt === name) own.set(id, name);
        }
        if (s.op === 'pause') jot({ op: 'update', id: todo.id, paused: s.ring });
        if (s.op === 'due') jot({ op: 'update', id: todo.id, due_on: '2026-12-09' });
        if (todo.title !== before) renamed++;
        for (const t of todos) {
          const rows = ledger.db.prepare('SELECT id,name,prompt FROM schedules WHERE recent_id=? AND enabled=1 AND deleted_at IS NULL').all(t.id) as { id: string; name: string; prompt: string }[];
          for (const r of rows) {
            const expected = own.get(r.id) ?? t.title;
            if (own.has(r.id)) owned++; else checked++;
            expect([r.name, r.prompt]).toEqual([expected, expected]);
          }
        }
      }
    } finally { ledger.db.exec('ROLLBACK TO one'); ledger.db.exec('RELEASE one'); }
  }, { runs: 250 });
  expect(renamed).toBeGreaterThan(150);
  expect(owned).toBeGreaterThan(50);
  expect(checked).toBeGreaterThan(300);
});
