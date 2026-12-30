import { afterAll, expect, test } from 'vitest';
import { doubtLines } from '../../src/verify/index.ts';
import { stageReports } from '../../src/ledger/reports.ts';
import { resultDigest } from '../../src/ledger/worker-results.ts';
import { bare } from './ledger-inv2-rig.ts';
import { everyOne, product } from './kit.ts';

const b = bare();
afterAll(() => { b.close(); });
const T0 = Date.UTC(2026, 11, 1);
const iso = (at: number) => new Date(at).toISOString();
const setTicket = (id: string, status: string, at: number, outcome: string | null = null) => b.run('UPDATE tickets SET status=?,outcome=?,updated_at=? WHERE id=?', status, outcome, iso(at), id);
const reports = () => b.all<{ body: string }>("SELECT body FROM inbound WHERE source='report' ORDER BY rowid").map((r) => r.body);

const KINDS = ['criterion', 'command', 'screenshot', 'judge'] as const;
const STATUSES = ['pass', 'fail', 'skipped', 'unknown'] as const;
const checkOf = (kind: typeof KINDS[number], i: number) => kind === 'criterion' ? { kind, name: 'tests_pass' } : kind === 'command' ? { kind, cmd: `run${i}` } : kind === 'screenshot' ? { kind, url: `u${i}` } : { kind, rubric: `q${i}` };

test('停在核实时，汇报句和摘要列出每条没过的检查，过了的不列', () => {
  const id = b.plain('改版').id;
  let listed = 0; let omitted = 0;
  const one = [...product(KINDS, STATUSES)];
  let n = 0;
  const total = everyOne(product(one, one), ([x, y]) => b.scratch(() => {
    const tampered = n++ % 3 === 0;
    const checks = [x, y].map(([kind, status], i) => ({ check: checkOf(kind, i), status, reason: `原因${i}号`, ms: 1 }));
    const body = JSON.stringify({ ticket_id: id, checks, tamper: tampered ? ['old.test.ts'] : [] });
    setTicket(id, 'waiting_user', T0);
    b.run("UPDATE assignments SET status='completed' WHERE ticket_id=?", id);
    b.run("INSERT INTO inbound(id,source,thread_id,ticket_id,body,created_at) VALUES('w','worker','thr-main',?,?,'x')", id, body);
    stageReports(b.ledger, T0);
    const [said] = reports(); expect(reports()).toHaveLength(1);
    const digest = resultDigest(body);
    for (const [i, [kind, status]] of [x, y].entries()) {
      const bad = status === 'fail' || status === 'unknown' || (status === 'skipped' && (kind === 'criterion' || kind === 'command'));
      for (const text of [said as string, digest]) expect(text.includes(`原因${i}号`)).toBe(bad);
      if (bad) listed++; else omitted++;
    }
    for (const text of [said as string, digest]) expect(text.includes('old.test.ts')).toBe(tampered);
    expect(doubtLines({ checks: checks as never, tamper: [] }).every((line) => (said as string).includes(line))).toBe(true);
  }));
  expect(total).toBe(256);
  expect(listed).toBeGreaterThan(200);
  expect(omitted).toBeGreaterThan(150);
});
