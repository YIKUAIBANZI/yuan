import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { BrainPermits } from '../../src/agent/brain/permits.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { addApproval } from '../../src/ledger/inbox.ts';
import { forAll, type Draw } from './kit.ts';

it('工人卡和前台卡随机出卡决议时在等的短码两两不同', async () => {
  const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-codes-')));
  const { db } = ledger;
  db.prepare("INSERT INTO settings(key,value,updated_at) VALUES('channels.order','[\"telegram\"]','x')").run();
  db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES ('k','t','g','waiting_user','{}','x','x')").run();
  const permits = new BrainPermits(ledger);
  const codes = () => db.prepare("SELECT short_code FROM approvals WHERE status='pending' AND short_code IS NOT NULL UNION ALL SELECT short_code FROM brain_permissions WHERE status='pending'").pluck().all() as string[];
  let most = 0; let made = 0;
  // 码池只有 192 个：先压到快满，撞码才真的会发生。
  await forAll((d: Draw) => d.list(() => ({ kind: d.pick(['worker', 'front', 'decide'] as const), at: d.int(0, 200) }), 170, 190), async (ops) => {
    db.exec('SAVEPOINT s');
    const stop = new AbortController();
    const waiting: Promise<unknown>[] = [];
    try {
      for (const op of ops) {
        if (codes().length >= 180 || op.kind === 'decide' && op.at < 60) {
          const open = db.prepare("SELECT id FROM brain_permissions WHERE status='pending'").pluck().all() as string[];
          const worker = db.prepare("SELECT id FROM approvals WHERE status='pending'").pluck().all() as string[];
          if (open.length && op.at % 2) permits.decide(open[op.at % open.length] as string, 'reject', 'test');
          else db.prepare("UPDATE approvals SET status='denied' WHERE id=?").run(worker[op.at % worker.length] ?? '');
          continue;
        }
        made++;
        if (op.kind === 'worker') addApproval(ledger, 'k', 'steer_action', {});
        else waiting.push(permits.approve({ brain: 'claude', channel: 'web', turnId: 't', tool: 'Bash', detail: 'ls' }, stop.signal));
      }
      const now = codes();
      expect(new Set(now).size).toBe(now.length);
      most = Math.max(most, now.length);
    } finally { stop.abort(); await Promise.all(waiting); db.exec('ROLLBACK TO s'); db.exec('RELEASE s'); }
  }, { runs: 6 });
  expect(most).toBeGreaterThan(120);
  expect(made).toBeGreaterThan(700);
  ledger.close();
});
