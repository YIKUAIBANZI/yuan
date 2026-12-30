import type Database from 'better-sqlite3';
import { afterAll, expect, test } from 'vitest';
import { stageReports } from '../../src/ledger/reports.ts';
import { bare } from './ledger-inv2-rig.ts';
import { forAll } from './kit.ts';

const b = bare();
afterAll(() => { b.close(); });
const T0 = Date.UTC(2026, 11, 1);
const iso = (at: number) => new Date(at).toISOString();
const asgOf = (id: string) => (b.tickets.latest(id) as { id: string }).id;
let extra = 0;
/** 换一个工人接着做：同一张票同一会话多一轮。 */
function nextRound(id: string, status = 'running') {
  const a = b.tickets.latest(id) as { id: string; session_id: string; worker: string; node_id: string };
  b.run('INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES(?,?,?,?,?,?)', `asg-x${++extra}`, id, a.session_id, a.worker, a.node_id, status);
}
const setTicket = (id: string, status: string, at: number, outcome: string | null = null) => b.run('UPDATE tickets SET status=?,outcome=?,updated_at=? WHERE id=?', status, outcome, iso(at), id);

const SHAPES = ['open', 'running', 'waiting_user', 'ended'] as const;
type Spec = { status: typeof SHAPES[number]; outcome: string; runs: number; bot: boolean; paused: boolean; delegating: boolean; steering: boolean };
const spec = (x: Parameters<Parameters<typeof forAll>[0]>[0]): Spec => ({ status: x.pick(SHAPES), outcome: x.pick(['done', 'failed', 'cancelled', 'end']), runs: x.int(0, 2), bot: x.int(0, 4) === 0, paused: x.int(0, 3) === 0, delegating: x.int(0, 3) === 0, steering: x.int(0, 3) === 0 });
/** 照规则写的账本状态，返回应当记下的终态事实。 */
function build(specs: Spec[]) {
  b.run("INSERT OR IGNORE INTO bots(id,name,role,status,created_at) VALUES('bot','专','专','live','x')");
  const expected: { op: string; ticket: string }[] = [];
  for (const [i, s] of specs.entries()) {
    const id = b.plain(`t${i}`).id;
    if (s.runs === 0) b.run('DELETE FROM assignments WHERE ticket_id=?', id);
    if (s.runs === 2) nextRound(id, 'completed');
    const outcome = s.status === 'ended' ? s.outcome : null;
    setTicket(id, s.status, T0 + (specs.length - i) * 1000, outcome);
    if (s.bot) b.run("UPDATE tickets SET bot_id='bot' WHERE id=?", id);
    const paused = s.paused && s.status === 'waiting_user' && s.runs > 0;
    if (paused) b.run("UPDATE assignments SET status='stopped',cancel_kind='pause' WHERE id=?", asgOf(id));
    if (s.delegating && s.runs > 0) b.run("INSERT INTO delegations(id,op_id,ticket_id,assignment_id,question,status,created_at) VALUES(?,?,?,?,'问','pending','x')", `d${id}`, `d${id}`, id, asgOf(id));
    if (s.steering) b.run("INSERT INTO steers(id,ticket_id,source,text,status,created_at,op_id) VALUES(?,?,'card','x','recorded','x',?)", `s${id}`, id, `s${id}`);
    const due = (s.status === 'ended' || s.status === 'waiting_user') && !s.bot && !paused && !(s.status === 'waiting_user' && ((s.delegating && s.runs > 0) || s.steering));
    if (due) expected.push({ op: `ticket:${id}:${b.tickets.latest(id)?.id}:${s.status}:${outcome}`, ticket: id });
  }
  return expected;
}
const recorded = () => b.all<{ op: string; ticket: string }>("SELECT op_id AS op,ticket_id AS ticket FROM report_facts WHERE op_id LIKE 'ticket:%' ORDER BY id");

test('补账记下的终态事实正是该记的那些，重跑一次不多记', async () => {
  let due = 0; let skipped = 0;
  await forAll((d) => d.list(spec, 1, 7), (specs) => b.scratch(() => {
    const expected = build(specs);
    stageReports(b.ledger, T0 + 60_000);
    expect(recorded().map((r) => r.op).sort()).toEqual(expected.map((r) => r.op).sort());
    stageReports(b.ledger, T0 + 61_000);
    expect(recorded()).toHaveLength(expected.length);
    due += expected.length; skipped += specs.length - expected.length;
  }), { runs: 50 });
  expect(due).toBeGreaterThan(40);
  expect(skipped).toBeGreaterThan(40);
});

test('同一拍要记的几张票按建票先后记，和状态、更新时间无关', async () => {
  let mixed = 0;
  await forAll((d) => d.list((x) => ({ ...spec(x), status: x.pick(['ended', 'waiting_user'] as const), bot: false, paused: false, delegating: false, steering: false }), 2, 8), (specs) => b.scratch(() => {
    const expected = build(specs);
    stageReports(b.ledger, T0 + 60_000);
    expect(recorded().map((r) => r.ticket)).toEqual(expected.map((r) => r.ticket));
    if (specs.some((s, i) => s.status === 'ended' && specs.slice(i + 1).some((t) => t.status === 'waiting_user'))) mixed++;
    if (specs.some((s, i) => s.status === 'waiting_user' && specs.slice(i + 1).some((t) => t.status === 'ended'))) mixed++;
  }), { runs: 40 });
  expect(mixed).toBeGreaterThan(25);
});

function queries(fn: () => void): number {
  let count = 0;
  const db = b.ledger.db; const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const stmt = prepare(sql) as Database.Statement;
    return new Proxy(stmt, { get: (target, key) => {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => { if (key === 'all' || key === 'get' || key === 'run') count++; return (value as (...a: unknown[]) => unknown).apply(target, args); };
    } });
  }) as typeof db.prepare;
  try { fn(); } finally { db.prepare = prepare; }
  return count;
}
test('记过的结束票再多，每秒补账跑的查询次数不变', async () => {
  const cost = (n: number) => b.scratch(() => {
    build(Array.from({ length: n }, () => ({ status: 'ended', outcome: 'done', runs: 1, bot: false, paused: false, delegating: false, steering: false })));
    stageReports(b.ledger, T0); stageReports(b.ledger, T0 + 1000);
    expect(recorded()).toHaveLength(n);
    return queries(() => { stageReports(b.ledger, T0 + 2000); });
  });
  const one = cost(1);
  expect(one).toBeGreaterThan(0);
  await forAll((d) => d.int(2, 40), (n) => { expect(cost(n)).toBe(one); }, { runs: 8 });
});

