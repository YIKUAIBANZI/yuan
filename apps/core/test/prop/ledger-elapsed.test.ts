import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { TaskThreadResponse } from '@yuan/shared';
import { mountUi } from '../../src/http/ui.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { Tickets } from '../../src/ledger/tickets.ts';
import { present } from '../helpers.ts';
import { forAll } from './kit.ts';

const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-elapsed-'));
let ledger: Ledger;
beforeAll(() => { ledger = new Ledger(dir); });
afterAll(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });

it('不管派过几次、走了多少步，用时起点都是第一次开工的时间', async () => {
  const at = (min: number) => new Date(Date.parse('2026-12-01T00:00:00Z') + min * 60_000).toISOString();
  let resumed = 0; let long = 0; let never = 0; let n = 0;
  await forAll((d) => d.list((e) => ({ wait: e.int(0, 500), started: e.int(0, 2) > 0, steps: e.pick([0, 1, 5, 6, 40, 320]) }), 1, 5), (rounds) => {
    const tickets = new Tickets(ledger);
    const ticket = tickets.dispatch(`elapsed-${++n}`, { title: '查', goal: '查', repo: dir, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
    const first = present(tickets.latest(ticket.id));
    let clock = 0; let want: string | undefined;
    rounds.forEach((round, i) => {
      const id = i === 0 ? first.id : `asg-${n}-${i}`;
      if (i > 0) ledger.db.prepare("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES(?,?,?,'fake','mac','queued')").run(id, ticket.id, first.session_id);
      clock += round.wait;
      if (!round.started) return;
      want ??= at(clock);
      ledger.db.prepare("UPDATE assignments SET status=?,started_at=?,ended_at=? WHERE id=?").run(i === rounds.length - 1 ? 'running' : 'failed', at(clock), i === rounds.length - 1 ? null : at(clock + 1), id);
      const event = ledger.db.prepare('INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES(?,?,?,?)');
      ledger.db.transaction(() => { for (let s = 0; s < round.steps; s++) event.run(id, 'tool_call', JSON.stringify({ toolCallId: `${s}`, title: 'ls' }), at(clock += 1)); })();
    });
    expect(tickets.view(ticket.id)?.started_at).toBe(want);
    expect(tickets.list().find((t) => t.id === ticket.id)?.started_at).toBe(want);
    if (want === undefined) never++;
    if (rounds.filter((r) => r.started).length > 1) resumed++;
    if (rounds.some((r) => r.steps > 5)) long++;
  }, { runs: 60 });
  expect(never).toBeGreaterThan(1);
  expect(resumed).toBeGreaterThan(20);
  expect(long).toBeGreaterThan(20);
  const app = new Hono();
  mountUi(app, { ledger, workers: () => undefined, workerContext: () => ({}) as never, brains: () => ({}) });
  let checked = 0;
  for (const t of new Tickets(ledger).list()) {
    const thread = await (await app.request(`/api/ui/tasks/${t.id}/thread`)).json() as TaskThreadResponse;
    expect(thread.started_at ?? undefined).toBe(t.started_at);
    checked++;
  }
  expect(checked).toBeGreaterThan(30);
});
