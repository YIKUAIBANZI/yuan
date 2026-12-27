import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Ledger } from '../src/ledger/db.ts';
import { assignmentTransition, stopStatus } from '../src/ledger/assignments.ts';
import { ticketTransition, Tickets } from '../src/ledger/tickets.ts';
import { EffectDispatcher } from '../src/ledger/effects.ts';
import { ASSIGNMENT_STATUSES, TICKET_STATUSES } from '@yuan/shared';

const dirs: string[] = [];
const ledgers: Ledger[] = [];
function setup() { const dir = mkdtempSync(join(tmpdir(), 'yuan-m2-')); dirs.push(dir); const l = new Ledger(dir); ledgers.push(l); return l; }
afterEach(() => { for (const l of ledgers.splice(0)) l.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
describe('M2 pure state tables', () => {
  it('checks every legal and illegal assignment edge', () => {
    const edges: Record<string, string[]> = { queued: ['starting', 'failed', 'stop_requested'], starting: ['running', 'failed', 'unknown', 'stop_requested'], running: ['completed', 'failed', 'unknown', 'stop_requested'], stop_requested: ['stopped', 'failed', 'completed'], stopped: [], completed: [], failed: [], unknown: ['failed','stop_requested'] };
    for (const from of ASSIGNMENT_STATUSES) for (const to of ASSIGNMENT_STATUSES) {
      if (edges[from]?.includes(to)) expect(assignmentTransition(from, to)).toBe(to);
      else expect(() => assignmentTransition(from, to)).toThrow();
    }
  });
  it('checks every ticket edge and guarded reopen', () => {
    const edges: Record<string, string[]> = { open: ['running', 'waiting_user', 'ended'], running: ['waiting_user', 'ended'], waiting_user: ['running', 'ended'], ended: [] };
    for (const from of TICKET_STATUSES) for (const to of TICKET_STATUSES) {
      if (edges[from]?.includes(to)) expect(ticketTransition(from, to)).toBe(to);
      else expect(() => ticketTransition(from, to)).toThrow();
    }
    expect(ticketTransition('ended', 'open', { banz: true, withinMandate: true, outcome: 'done' })).toBe('open');
    // 只有核实做完的票能被点名续做；没核实、失败、停止的都不重开。
    for (const outcome of ['end', 'failed'] as const) expect(() => ticketTransition('ended', 'open', { banz: true, withinMandate: true, outcome })).toThrow();
    expect(() => ticketTransition('ended', 'open', { banz: true, withinMandate: false, outcome: 'done' })).toThrow();
    expect(() => ticketTransition('ended', 'open', { banz: true, withinMandate: true, outcome: 'cancelled' })).toThrow();
  });
  it('maps stop reasons without claiming unrequested cancellation', () => {
    expect(stopStatus('end_turn')).toBe('completed');
    for (const reason of ['cancelled', 'max_tokens', 'refusal', 'anything']) expect(stopStatus(reason)).toBe('failed');
  });
});
it('dispatch is one transaction, replay returns the same ticket and two subscriptions', () => {
  const l = setup(); const tickets = new Tickets(l);
  const input = { title: 'test', goal: 'test goal', repo: '/tmp/repo', worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac' };
  const first = tickets.dispatch('dispatch:turn-1:1', input);
  expect(tickets.dispatch('dispatch:turn-1:1', input).id).toBe(first.id);
  for (const table of ['tickets', 'assignments', 'effects', 'sessions']) expect(l.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 1 });
  expect(l.db.prepare('SELECT count(*) AS n FROM subscriptions').get()).toEqual({ n: 2 });
  l.db.exec("CREATE TRIGGER fail_effect BEFORE INSERT ON effects BEGIN SELECT RAISE(ABORT, 'crash'); END");
  expect(() => tickets.dispatch('dispatch:turn-2:1', input)).toThrow();
  expect(l.db.prepare('SELECT count(*) AS n FROM tickets').get()).toEqual({ n: 1 });
});
it('outbox retries 1s/5s/30s/2min, preserves attempts, alerts exactly once and never repeats done', async () => {
  const l = setup(); new Tickets(l).dispatch('dispatch:t:1', { title: 't', goal: 'g', repo: '/tmp/r', worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac' });
  let now = 0; let calls = 0; let alerts = 0;
  const d = new EffectDispatcher({ ledger: l, now: () => now, execute: async () => { calls++; throw new Error('fake failure'); }, onFailed: () => { alerts++; } });
  for (const [i, backoff] of [1000, 5000, 30000, 120000, 0].entries()) {
    expect(await d.runOnce()).toBe(true);
    const e = l.db.prepare('SELECT * FROM effects').get() as { attempts: number; status: string; next_at: string };
    expect(e.attempts).toBe(i + 1);
    if (backoff) { expect(await d.runOnce()).toBe(false); now += backoff; }
    else expect(e.status).toBe('failed');
  }
  expect(calls).toBe(5); expect(alerts).toBe(1);
  expect(l.db.prepare('SELECT count(*) AS n FROM inbox_items').get()).toEqual({ n: 1 });
  expect(await d.runOnce()).toBe(false);
  new Tickets(l).dispatch('dispatch:t:2', { title: 't', goal: 'g', repo: '/tmp/r', worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac' });
  const good = new EffectDispatcher({ ledger: l, execute: async () => { calls++; return 'ok'; } });
  await good.runOnce(); await good.runOnce(); expect(calls).toBe(6);
});
it('a fifth crashed attempt already consumes the limit; reconciliation cannot execute a sixth time', async () => {
  const l = setup(); new Tickets(l).dispatch('dispatch:exhausted:1', { title: 't', goal: 'g', repo: '/tmp/r', worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac' });
  l.db.exec("UPDATE effects SET attempts=5,status='pending'"); let calls = 0;
  const d = new EffectDispatcher({ ledger: l, execute: async () => { calls++; } });
  await d.runOnce(); expect(calls).toBe(0); expect(l.db.prepare('SELECT status,attempts FROM effects').get()).toEqual({ status: 'failed', attempts: 5 });
  expect(l.db.prepare('SELECT count(*) AS n FROM inbox_items').get()).toEqual({ n: 1 });
});
