import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { Ledger } from '../../src/ledger/db.ts';
import { undoChange, undoLatest } from '../../src/settings/changes.ts';
import { change } from '../../src/settings/http.ts';
import { getSetting, type Live, type SettingValues } from '../../src/settings/store.ts';
import { testConfig, testLive } from '../helpers.ts';
import { explore, forAll } from './kit.ts';

const opened: Ledger[] = [];
afterAll(() => opened.forEach((l) => l.close()));
function rig() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-undo-'));
  const live: Live = testLive(testConfig(dataDir, 'http://127.0.0.1:9'));
  const ledger = new Ledger(dataDir); opened.push(ledger);
  const deps = { ledger, live, emit: () => {} };
  const set = (name: string, actor: 'owner' | 'yuan') => change(deps, 'agent.name', name, actor, { before: getSetting(ledger, 'agent.name') ?? '元' });
  return { ledger, deps, set, name: () => getSetting(ledger, 'agent.name') ?? '元' };
}

it('只撤最后一条还没撤的改动时回到那条之前的值', () => {
  const r = rig();
  const names = () => r.ledger.db.prepare('SELECT before,after,undone_at IS NOT NULL u FROM setting_changes ORDER BY id').all();
  const last = () => r.ledger.db.prepare("SELECT id FROM setting_changes WHERE actor='yuan' ORDER BY id DESC LIMIT 1").pluck().get() as number;
  let checked = 0;
  const found = explore(r.ledger.db, {
    ops: Object.fromEntries(['A', 'B', 'C'].map((n) => [n, () => r.set(n, 'yuan')])), depth: 4,
    key: () => JSON.stringify([names(), r.name()]),
    invariant: () => {
      if (!(names() as unknown[]).length) return;
      const before = r.ledger.db.prepare('SELECT before FROM setting_changes WHERE id=?').pluck().get(last()) as string;
      r.ledger.db.exec('SAVEPOINT u'); undoChange(r.deps, last()); const got = r.name(); r.ledger.db.exec('ROLLBACK TO u'); r.ledger.db.exec('RELEASE u');
      expect(got).toBe(JSON.parse(before)); checked++;
    },
  });
  expect(checked).toBe(found.states - 1);
  expect(checked).toBeGreaterThan(50);
});

it('撤销元的旧改动不盖掉主人后来对同一项的改动', () => {
  const r = rig();
  const first = r.set('B', 'yuan');
  r.set('C', 'owner');
  undoChange(r.deps, first);
  expect(r.name()).toBe('C');
});

it('撤销一条预算改动不动另一条改过的上限', () => {
  const r = rig();
  const budget = (patch: Partial<SettingValues['budget']>) => {
    const now = getSetting(r.ledger, 'budget') ?? { ticket_tokens: 1, day_tokens: 1, month_usd: null };
    return change(r.deps, 'budget', { ...now, ...patch } as SettingValues['budget'], 'yuan', { before: now as SettingValues['budget'] });
  };
  const first = budget({ ticket_tokens: 2 });
  budget({ day_tokens: 3 });
  undoChange(r.deps, first);
  expect(getSetting(r.ledger, 'budget')).toMatchObject({ ticket_tokens: 1, day_tokens: 3 });
});

it('两条改动全部撤掉后回到最初的值且与先后无关', () => {
  const r = rig();
  const first = r.set('B', 'yuan');
  const second = r.set('C', 'yuan');
  undoChange(r.deps, first);
  undoChange(r.deps, second);
  expect(r.name()).toBe('元');
});

it('任意改、任意撤：每一格总是最后一条没撤的改动留下的值，别的格不动，全撤完回到最初', async () => {
  const CELLS = ['name', 'ticket_tokens', 'day_tokens', 'month_usd'] as const;
  type Cell = (typeof CELLS)[number];
  const r = rig();
  const budget = () => getSetting(r.ledger, 'budget') as SettingValues['budget'];
  const now = (): Record<Cell, unknown> => ({ name: r.name(), ticket_tokens: budget().ticket_tokens, day_tokens: budget().day_tokens, month_usd: budget().month_usd });
  let undone = 0; let kept = 0; let chat = 0; let back = 0; let resaved = 0;
  await forAll((d) => d.list((x) => ({ op: x.pick(['yuan', 'yuan', 'owner', 'back', 'resave', 'undo', 'undo', 'latest'] as const), cell: x.int(0, 3), at: x.int(0, 7) }), 1, 14), (ops) => {
    r.ledger.db.exec('SAVEPOINT run');
    try {
      change(r.deps, 'agent.name', '元', 'owner');
      change(r.deps, 'budget', { ticket_tokens: 1, day_tokens: 1, month_usd: 1 }, 'owner');
      const start = now();
      const made: { id: number; cell: Cell; value: unknown; actor: string; live: boolean }[] = [];
      const want = () => Object.fromEntries(CELLS.map((c) => [c, made.findLast((m) => m.cell === c && m.live)?.value ?? start[c]]));
      let seq = 1;
      // 原样重存上限时一条流水管三格：撤它就三格一起撤，后面哪一格都没有别的改动时值才没动不了。
      const later = (m: (typeof made)[number]) => made.filter((e) => e.id === m.id).every((e) => made.some((o) => o.cell === e.cell && o.live && o.id > e.id));
      const drop = (id: number) => made.forEach((e) => { if (e.id === id) e.live = false; });
      const undo = (m: (typeof made)[number]) => { if (later(m)) kept++; drop(m.id); undone++; };
      const put = (cell: Cell, value: unknown, actor: 'yuan' | 'owner') => cell === 'name' ? change(r.deps, 'agent.name', value as string, actor, { before: r.name() })
        : change(r.deps, 'budget', { ...budget(), [cell]: value }, actor, { before: budget() });
      for (const o of ops) {
        if (o.op === 'yuan' || o.op === 'owner') {
          // 月上限元改不了；每次给没用过的值，改回旧值的情形单独一条。
          const cell = CELLS[o.op === 'yuan' ? o.cell % 3 : o.cell] as Cell; const value = cell === 'name' ? `名${++seq}` : ++seq;
          made.push({ id: put(cell, value, o.op), cell, value, actor: o.op, live: true });
        } else if (o.op === 'back') {
          // 主人把这一格改回以前出现过的某个值（可能正好是现在的值）。
          const cell = CELLS[o.cell] as Cell; const old = [start[cell], ...made.filter((m) => m.cell === cell).map((m) => m.value)];
          const value = old[o.at % old.length]; const moved = now()[cell] !== value;
          const id = put(cell, value, 'owner');
          for (const c of moved ? [cell] : cell === 'name' ? [cell] : CELLS.slice(1)) made.push({ id, cell: c, value: now()[c], actor: 'owner', live: true });
          if (moved) back++; else resaved++;
        } else if (o.op === 'resave') {
          const cell = CELLS[o.cell] as Cell; const id = put(cell, now()[cell], 'owner');
          for (const c of cell === 'name' ? [cell] : CELLS.slice(1)) made.push({ id, cell: c, value: now()[c], actor: 'owner', live: true });
          resaved++;
        } else if (o.op === 'undo') {
          const mine = made.filter((m) => m.actor === 'yuan');
          const m = mine[o.at % (mine.length || 1)];
          if (!m) continue;
          undoChange(r.deps, m.id);
          if (m.live) undo(m);
        } else {
          const m = made.findLast((x) => x.actor === 'yuan' && x.live);
          const stays = m && later(m);
          const said = undoLatest(r.deps);
          expect(said === null).toBe(!m);
          if (!m) continue;
          expect(said?.includes('现在的值没动')).toBe(stays);
          undo(m); chat++;
        }
        expect(now()).toEqual(want());
      }
      for (const m of made.filter((x) => x.live).sort((a, b) => ((a.id * 7919) % 101) - ((b.id * 7919) % 101))) {
        undoChange(r.deps, m.id); drop(m.id);
        expect(now()).toEqual(want());
      }
      expect(now()).toEqual(start);
    } finally { r.ledger.db.exec('ROLLBACK TO run'); r.ledger.db.exec('RELEASE run'); }
  }, { runs: 150 });
  for (const n of [undone, kept, chat, back, resaved]) expect(n).toBeGreaterThan(20);
});

it('元改两次、主人改回第一次的值，两次都撤掉后仍是主人定的值', () => {
  const r = rig();
  const first = r.set('A', 'yuan');
  const second = r.set('B', 'yuan');
  r.set('A', 'owner');
  undoChange(r.deps, second);
  undoChange(r.deps, first);
  expect(r.name()).toBe('A');
});
