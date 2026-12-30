import { afterAll, expect, test } from 'vitest';
import { watchdogSchema } from '../../src/config.ts';
import { Watchdog } from '../../src/watchdog/watchdog.ts';
import { bare } from './ledger-inv2-rig.ts';
import { forAll } from './kit.ts';

const b = bare();
afterAll(() => { b.close(); });
const BASE = Date.UTC(2026, 10, 9);
const iso = (at: number) => new Date(at).toISOString();
const LIMIT = watchdogSchema.parse({}).no_events_min * 60_000;
const t = b.plain();
const first = () => b.tickets.latest(t.id) as { id: string; session_id: string; worker: string; node_id: string };
const event = (asg: string, kind: string, payload: unknown, at: number) => b.run('INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES(?,?,?,?)', asg, kind, JSON.stringify(payload), iso(at));
const alerts = () => b.all<{ rule: string }>('SELECT rule FROM watchdog_alerts').map((r) => r.rule);

test('刚重试过上游的只提醒不断开，静默超限又没有新重试的必判挂住', async () => {
  const hit = { retrying: 0, stale: 0, command: 0, quiet: 0 };
  await forAll((d) => ({ events: d.list((x) => ({ kind: x.pick(['retry', 'retry', 'message', 'call', 'done'] as const), gap: x.pick([1000, 60_000, 200_000, 599_000, 600_000, 900_000]), call: x.int(0, 1) }), 0, 8), idle: d.pick([1000, 599_000, 600_000, 1_200_000]) }), ({ events, idle }) => b.scratch(() => {
    const a = first().id;
    b.run("UPDATE assignments SET status='running',started_at=? WHERE id=?", iso(BASE), a);
    let now = BASE; let active = BASE; let retry: number | undefined; const open = new Set<number>();
    for (const e of events) {
      now += e.gap;
      if (e.kind === 'retry') { event(a, 'upstream_retry', { text: '上游报错 502' }, now); retry = now; continue; }
      active = now; retry = undefined;
      if (e.kind === 'message') { event(a, 'message_chunk', { content: { text: 'x' } }, now); open.clear(); }
      else if (e.kind === 'call') { event(a, 'tool_call', { toolCallId: `c${e.call}`, status: 'pending' }, now); open.add(e.call); }
      else { event(a, 'tool_result', { toolCallId: `c${e.call}`, status: 'completed' }, now); open.delete(e.call); }
    }
    now += idle;
    const reconnected: string[] = [];
    new Watchdog({ ledger: b.ledger, config: watchdogSchema.parse({ timeout_min: 10_000, repeat_tool_calls: 100 }), now: () => now, log: () => {}, settling: () => 'held', reconnect: (id) => reconnected.push(id) }).runOnce();
    const silent = now - active >= LIMIT;
    if (!silent) { expect([reconnected, alerts()]).toEqual([[], []]); hit.quiet++; return; }
    const judged = reconnected.length + alerts().filter((r) => r === 'no_events').length;
    expect(judged).toBe(1);
    if (retry !== undefined && now - retry < LIMIT) { expect(reconnected).toEqual([]); hit.retrying++; }
    else if (!open.size) { expect(reconnected).toEqual([a]); if (retry !== undefined) hit.stale++; }
    else if (retry === undefined) { expect(reconnected).toEqual([]); hit.command++; }
  }), { runs: 200 });
  expect(Object.entries(hit).filter(([, n]) => n <= 5)).toEqual([]);
});

test('不管续跑几回，一张票一条规则最多一张开着的卡，票结束后一张不剩', async () => {
  const hit = { repeated: 0, closed: 0 };
  const open = () => b.all<{ rule: string }>("SELECT json_extract(body,'$.rule') AS rule FROM inbox_items WHERE kind='alert' AND status='open' AND ref_id=?", t.id).map((r) => r.rule);
  await forAll((d) => d.list((x) => x.pick(['resume', 'scan', 'scan', 'wait', 'long', 'work', 'end'] as const), 2, 14), (ops) => b.scratch(() => {
    let now = BASE; let asg = first().id; let n = 0;
    b.run("UPDATE assignments SET status='running',started_at=? WHERE id=?", iso(now), asg);
    const dog = new Watchdog({ ledger: b.ledger, config: watchdogSchema.parse({ budget: { tokens: 10 } }), now: () => now, log: () => {} });
    let ended = false;
    for (const op of ops) {
      if (op === 'wait') now += 600_000;
      else if (op === 'long') now += 3_600_000;
      else if (op === 'work') event(asg, 'message_chunk', {}, now);
      else if (op === 'scan') dog.runOnce();
      else if (op === 'end') { if (!ended) { b.tickets.setState(t.id, 'ended', 'cancelled'); b.run("UPDATE assignments SET status='stopped' WHERE id=?", asg); ended = true; hit.closed += open().length === 0 && alerts().length ? 1 : 0; } }
      else if (!ended) {
        const a = first();
        b.run("UPDATE assignments SET status='failed' WHERE id=?", asg);
        asg = `r${++n}`;
        b.run("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status,started_at) VALUES(?,?,?,?,?,'running',?)", asg, t.id, a.session_id, a.worker, a.node_id, iso(now));
      }
      const rules = open();
      expect(rules).toEqual([...new Set(rules)]);
      if (ended) expect(rules).toEqual([]);
    }
    if (alerts().length > new Set(alerts()).size) hit.repeated++;
  }), { runs: 150 });
  expect(Object.entries(hit).filter(([, n]) => n <= 10)).toEqual([]);
});
