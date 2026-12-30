import type { WorkerResult } from '@yuan/shared';
import { expect, it } from 'vitest';
import { present, waitFor } from '../helpers.ts';
import { fixture } from '../m3-fixture.ts';
import { forAll } from './kit.ts';

it('记下断线又叫起巡检再来断，同一个进程也只断一次', async () => {
  let kills: number[] = []; let drop: ((e: Error) => void) | undefined; let rejectKill = false;
  let again = 0; let ticket = '';
  const f = fixture('normal', async (input) => {
    input.onSession(input.externalId ?? 's'); input.onEvent('init_verified', {});
    const at = kills.push(0) - 1;
    const result = new Promise<WorkerResult>((_resolve, reject) => { drop = reject; });
    void result.catch(() => {});
    return { pid: 0, command: 'fake', result, cancel: async () => {}, kill: async () => { kills[at] = (kills[at] ?? 0) + 1; if (rejectKill) throw new Error('杀不干净'); } };
  }, {
    // 像巡检那样：一有事件就再判一次没动静。限个次数，免得坏了以后停不下来。
    workerEvent: () => { const a = f.tickets.latest(ticket); if (a && again++ < 200) f.runner.reconnect(a.id); },
  });
  const seen = { repeated: 0, rounds: 0 }; let n = 0;
  await forAll((g) => g.list(() => g.pick(['reconnect', 'reconnect', 'die', 'run'] as const), 2, 7).concat(g.bool() ? ['reconnect' as const] : []).map((op) => ({ op, bad: g.bool() })), async (ops) => {
    ticket = f.tickets.dispatch(`rc${n++}`, { title: 'r', goal: 'g', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] }).id;
    kills = []; drop = undefined;
    const run = async () => {
      const e = f.effects().find((x) => ['start_assignment', 'resume'].includes(x.kind) && x.status === 'pending' && x.payload.includes(ticket));
      if (!e) return;
      await f.runner.execute(e); f.ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id); seen.rounds++;
    };
    await run();
    for (const { op, bad } of ops) {
      rejectKill = bad; again = 0;
      const a = present(f.tickets.latest(ticket));
      if (op === 'reconnect') { if (kills.at(-1)) seen.repeated++; f.runner.reconnect(a.id); }
      else if (op === 'die' && drop) { const end: (e: Error) => void = drop; drop = undefined; end(new Error('connection closed')); await waitFor(() => f.runner.settling(a.id) === null); }
      else if (op === 'run') await run();
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(Math.max(0, ...kills), op).toBeLessThanOrEqual(1);
      expect(f.ledger.db.prepare("SELECT assignment_id FROM worker_events w JOIN assignments a ON a.id=w.assignment_id WHERE a.ticket_id=? AND kind='stalled' GROUP BY assignment_id HAVING COUNT(*)>1").all(ticket), op).toEqual([]);
    }
    const end = drop as ((e: Error) => void) | undefined; const a = present(f.tickets.latest(ticket)).id;
    if (end) { again = 200; end(new Error('收尾')); await waitFor(() => f.runner.settling(a) === null); }
    f.ledger.db.prepare("UPDATE effects SET status='done' WHERE status='pending'").run();
  }, { runs: 20, seed: 6 });
  expect(seen.repeated).toBeGreaterThan(10);
  expect(seen.rounds).toBeGreaterThan(20);
});
