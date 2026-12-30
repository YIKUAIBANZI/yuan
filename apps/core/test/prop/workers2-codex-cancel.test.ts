import { expect, it } from 'vitest';
import { present } from '../helpers.ts';
import { everyOne, product } from './kit.ts';
import { rig } from './workers2-rig.ts';

it('cancelled 结束只有是 Codex、本轮拒过命令且没人叫停或打断时，才按正常结束算', async () => {
  const r = rig(); let n = 0;
  const domain = [...product(['codex-acp', 'claude-agent-acp'] as const, [false, true], ['none', 'stop', 'steer', 'pause'] as const, ['cancelled', 'end_turn'] as const)]
    // 正常结束的那一半不分适配器以外的情况，只留没人插手的。
    .filter(([, , asked, reason]) => reason === 'cancelled' || asked === 'none');
  const outcomes: { adapter: string; denied: boolean; asked: string; reason: string; aborted: number; status: string }[] = [];
  for (const [adapter, denied, asked, reason] of domain) {
    present(r.workers.workers.fake).adapter = adapter;
    const ticket = r.dispatch(`c${n++}`);
    await r.run('start_assignment', ticket.id);
    const a = present(r.tickets.latest(ticket.id)); const round = present(r.rounds.at(-1));
    if (denied) round.input.onEvent('permission_denied', {});
    if (asked === 'stop') r.ledger.db.prepare("UPDATE assignments SET status='stop_requested' WHERE id=?").run(a.id);
    if (asked === 'pause') r.ledger.db.prepare("UPDATE assignments SET status='stop_requested',cancel_kind='pause' WHERE id=?").run(a.id);
    if (asked === 'steer') r.ledger.db.prepare("UPDATE assignments SET cancel_kind='steer' WHERE id=?").run(a.id);
    round.end({ stopReason: reason }); await r.settled(ticket.id);
    const aborted = r.ledger.db.prepare("SELECT 1 FROM worker_events WHERE assignment_id=? AND kind='reject_abort'").all(a.id).length;
    outcomes.push({ adapter, denied, asked, reason, aborted, status: r.tickets.assignment(a.id).status });
  }
  expect(everyOne(outcomes, (o) => {
    const normal = o.adapter === 'codex-acp' && o.denied && o.reason === 'cancelled' && o.asked === 'none';
    expect(o.aborted).toBe(normal ? 1 : 0);
    if (o.asked === 'none') expect(o.status === 'completed').toBe(normal || o.reason === 'end_turn');
    if (o.asked === 'stop' || o.asked === 'pause') expect(o.status).toBe('stopped');
  })).toBe(20);
}, 60_000);
