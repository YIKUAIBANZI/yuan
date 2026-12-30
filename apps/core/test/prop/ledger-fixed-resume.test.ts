import { afterAll, expect, test, vi } from 'vitest';
import { recoverAssignment, retryStart } from '../../src/ledger/reconcile.ts';
import { retriesUsed } from '../../src/ledger/inbox-actions.ts';
import { requestPause, resumeParked, settlePaused } from '../../src/ledger/pause.ts';
import { switchWorker } from '../../src/ledger/worker-quota.ts';
import { codexRetry } from '../../src/workers/upstream.ts';
import { everyOne, forAll, product } from './kit.ts';
import { bare } from './ledger-inv2-rig.ts';

const b = bare();
afterAll(() => { b.close(); vi.useRealTimers(); });
const t = b.plain();
const latest = () => b.tickets.latest(t.id) as NonNullable<ReturnType<typeof b.tickets.latest>>;
const scratch = <T>(body: () => T) => b.scratch(() => { b.run("UPDATE sessions SET external_id='ext'"); return body(); });
const working = () => { b.run("UPDATE assignments SET status='running' WHERE id=?", latest().id); b.run("UPDATE tickets SET status='running' WHERE id=?", t.id); return latest(); };
function crash(error = '进程没了', upstream = false, statuses: (number | null)[] = []) {
  const a = working();
  for (const status of statuses) b.tickets.event(a.id, 'upstream_retry', { text: status === null ? '和上游断了' : `上游报错 ${status}`, status });
  b.tickets.event(a.id, 'worker_error', { error, ...(upstream && { upstream: true }) });
  recoverAssignment(b.tickets, a.id, () => {});
  return latest().id !== a.id;
}
function round(flags: object) {
  const a = working();
  b.run("UPDATE assignments SET status='completed' WHERE id=?", a.id);
  const id = `${a.id}+`;
  b.run("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES(?,?,?,?,?,'queued')", id, t.id, a.session_id, a.worker, a.node_id);
  b.tickets.effect(`round:${id}`, 'resume', { assignmentId: id, ticketId: t.id, ...flags });
}

test('不管怎么续跑过，重试次数只数故障续跑和手动重试', async () => {
  const OPS = ['crash', 'startFail', 'quotaResume', 'quotaSwitch', 'nudge', 'steer', 'pauseResume', 'manual'] as const;
  const seen = new Set<string>(); let refused = 0; let n = 0;
  await forAll((d) => d.list((x) => x.pick(OPS), 1, 9), (ops) => scratch(() => {
    let faults = 0;
    for (const op of ops) {
      seen.add(op);
      if (op === 'crash') { if (crash()) faults++; else { expect(faults).toBeGreaterThanOrEqual(2); refused++; return; } }
      else if (op === 'startFail') { const a = working(); if (retryStart(b.tickets, a, '起不来')) faults++; else { expect(faults).toBeGreaterThanOrEqual(2); refused++; } }
      else if (op === 'quotaResume') round({ quotaResume: true });
      else if (op === 'nudge') round({ nudge: true });
      else if (op === 'steer') round({ steer: true });
      else if (op === 'quotaSwitch') { working(); b.run("UPDATE tickets SET status='waiting_user' WHERE id=?", t.id); b.run("UPDATE assignments SET status='completed' WHERE id=?", latest().id); switchWorker(b.ledger, b.tickets.get(t.id) as typeof t, latest(), 'other'); b.run("UPDATE sessions SET external_id='ext'"); }
      else if (op === 'pauseResume') { const a = working(); requestPause(b.tickets, `p${++n}`, t.id); b.tickets.transition(a.id, 'stopped'); settlePaused(b.tickets, b.tickets.assignment(a.id), undefined, () => false); expect(resumeParked(b.tickets, t.id)).toBe(true); }
      else { b.run("INSERT INTO steers(id,ticket_id,source,text,status,created_at,op_id) VALUES(?,?,'card','x','adopted','x',?)", `m${++n}`, t.id, `inbox-retry:c${n}`); faults++; }
      expect(retriesUsed(b.ledger, t.id)).toBe(faults);
    }
  }), { runs: 120 });
  expect([...seen].sort()).toEqual([...OPS].sort());
  expect(refused).toBeGreaterThan(10);
});

test('开工失败几次，没送出的补充都带到下一轮，超过两次带着原话停下', () => {
  let carried = 0; let stopped = 0;
  const total = everyOne(product([1, 2, 3, 4], [0, 1, 2]), ([fails, when]) => scratch(() => {
    for (let i = 0; i < fails; i++) {
      const a = working();
      if (i === Math.min(when, fails - 1)) b.run("INSERT INTO steers(id,ticket_id,source,text,status,assignment_id,created_at,op_id) VALUES('s',?,'card','补充','recorded',?,'x','s')", t.id, a.id);
      const ok = retryStart(b.tickets, a, `原始报错${i}`);
      expect(ok).toBe(i < 2);
      if (!ok) { stopped++; expect(latest().id).toBe(a.id); return; }
      expect([b.tickets.assignment(a.id).status, b.tickets.assignment(a.id).error]).toEqual(['failed', `原始报错${i}`]);
      for (const s of b.all<{ assignment_id: string }>('SELECT assignment_id FROM steers')) { expect(s.assignment_id).toBe(latest().id); carried++; }
    }
  }));
  expect(total).toBe(12);
  expect(carried).toBeGreaterThan(8);
  expect(stopped).toBe(6);
});

const FAILURES = ['plain', 'cut', 502, 429] as const;
const fail = (kind: typeof FAILURES[number], i: number) => crash(`报错${i}`, kind !== 'plain', kind === 'plain' ? [] : [kind === 'cut' ? null : kind]);

test('上游答了话就不接回去，断线只接一次，别的故障最多接两次，停下时带最后的报错', () => {
  const lists: (typeof FAILURES[number])[][] = [];
  for (let n = 0, last: (typeof FAILURES[number])[][] = [[]]; n < 3; n++) { last = last.flatMap((l) => FAILURES.map((k) => [...l, k])); lists.push(...last); }
  const why = { answered: 0, cutTwice: 0, exhausted: 0 };
  expect(everyOne(lists, (kinds) => scratch(() => {
    let used = 0; let upstream = 0;
    for (const [i, kind] of kinds.entries()) {
      if (kind !== 'plain') upstream++;
      const stuck = typeof kind === 'number' || (kind === 'cut' && upstream >= 2);
      const want = !stuck && used < 2;
      expect(fail(kind, i)).toBe(want);
      if (want) { used++; continue; }
      if (typeof kind === 'number') why.answered++; else if (stuck) why.cutTwice++; else why.exhausted++;
      expect([latest().status, latest().error?.endsWith(`最后一次报错：报错${i}`)]).toEqual(['failed', true]);
      break;
    }
  }))).toBe(4 + 16 + 64);
  for (const n of Object.values(why)) expect(n).toBeGreaterThan(3);
});

test('上游回的状态码原样带上，没有状态码的才算断线', async () => {
  await forAll((d) => d.bool() ? d.int(400, 599) : null, (status) => {
    const got = codexRetry({ _meta: { codex: { error: { willRetry: true, codexErrorInfo: status === null ? 'x' : { responseStreamDisconnected: { httpStatusCode: status } } } } } });
    expect(got?.status).toBe(status);
  }, { runs: 100 });
});

test('连不上上游时续接先等一分钟再等五分钟，别的故障不等', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const waits = { 0: 0, 1: 0, 5: 0 };
  await forAll((d) => ({ at: d.int(0, 10 ** 8), kinds: d.list((x) => x.pick(['plain', 'cutStart', 'plainStart'] as const), 2, 2), first: d.pick(['plain', 'cut'] as const) }), (c) => scratch(() => {
    let now = Date.UTC(2026, 11, 1) + c.at;
    for (const [i, kind] of [c.first, ...c.kinds].entries()) {
      vi.setSystemTime(now += 3_600_000);
      let want: 0 | 1 | 5;
      if (kind === 'cutStart' || kind === 'plainStart') {
        const a = working();
        b.tickets.event(a.id, 'worker_error', { error: 'x', ...(kind === 'cutStart' && { upstream: true }) });
        if (!retryStart(b.tickets, a, 'x')) return;
        want = kind === 'cutStart' ? (i === 0 ? 1 : 5) : 0;
      } else {
        if (!fail(kind, i)) return;
        want = kind === 'cut' ? (i === 0 ? 1 : 5) : 0;
      }
      waits[want]++;
      const next = b.all<{ next_at: string }>("SELECT next_at FROM effects WHERE kind='resume' ORDER BY rowid DESC LIMIT 1")[0]?.next_at as string;
      expect(Math.max(0, Date.parse(next) - now)).toBe(want * 60_000);
    }
  }), { runs: 80 });
  vi.useRealTimers();
  for (const n of Object.values(waits)) expect(n).toBeGreaterThan(10);
});

