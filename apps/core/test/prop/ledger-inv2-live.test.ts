import { expect, test } from 'vitest';
import { reconcileLedger } from '../../src/ledger/reconcile.ts';
import { waitFor } from '../helpers.ts';
import { rig } from './ledger-rig.ts';
import { forAll } from './kit.ts';

const TABLE: Record<string, string[]> = { queued: ['starting', 'failed', 'stop_requested'], starting: ['running', 'failed', 'unknown', 'stop_requested'], running: ['completed', 'failed', 'unknown', 'stop_requested'], stop_requested: ['stopped', 'failed', 'completed'], unknown: ['failed', 'stop_requested'] };
const watch = (r: ReturnType<typeof rig>) => r.f.ledger.db.exec(`CREATE TEMP TABLE edges(a TEXT, b TEXT);
  CREATE TEMP TRIGGER ae AFTER UPDATE OF status ON assignments WHEN OLD.status<>NEW.status BEGIN INSERT INTO edges VALUES(OLD.status,NEW.status); END;`);

test('真收尾和真补话随机交错，终态不再改，每票至多一轮在跑', async () => {
  const seen = new Set<string>();
  await forAll((d) => ({ confirms: d.bool(), acts: d.list((x) => x.pick(['steer', 'send', 'send', 'end', 'fail', 'pause', 'stop', 'cancel', 'next', 'restart'] as const), 3, 9) }), async ({ confirms, acts }) => {
    const r = rig({ confirmsCancel: confirms, cancelGraceMs: 5 });
    watch(r);
    await r.startWorker();
    let n = 0;
    for (const act of acts) {
      const last = r.rounds.at(-1);
      try {
        if (act === 'steer') await r.steer(`补${n++}`);
        if (act === 'send' && r.pending('send_steer')) await r.f.execute('send_steer');
        if (act === 'end') last?.end();
        if (act === 'fail') last?.fail(new Error('断了'));
        if (act === 'pause') r.f.tickets.pause(`p${n++}`, r.id);
        if (act === 'stop') r.f.tickets.cancel(`c${n++}`, r.id);
        if (act === 'cancel' && r.pending('send_cancel')) await r.f.execute('send_cancel');
        if (act === 'next') for (const kind of ['resume', 'start_assignment'] as const) if (r.pending(kind)) await r.f.execute(kind);
        if (act === 'restart') reconcileLedger({ ledger: r.f.ledger, notify: () => {}, confirmExit: () => true });
      } catch { /* 这一步此刻做不了。 */ }
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(r.rows("SELECT 1 FROM assignments WHERE status IN ('queued','starting','running','stop_requested')").length).toBeLessThanOrEqual(1);
    }
    for (const e of r.rows<{ a: string; b: string }>('SELECT DISTINCT a,b FROM edges')) seen.add(`${e.a}>${e.b}`);
  }, { runs: 12, seed: 3 });
  const edges = [...seen].map((e) => e.split('>') as [string, string]);
  expect(edges.length).toBeGreaterThanOrEqual(7);
  expect(edges.filter(([a]) => ['completed', 'failed', 'stopped'].includes(a))).toEqual([]);
  expect(edges.filter(([a, b]) => !TABLE[a]?.includes(b)).map((e) => e.join('>')).filter((e) => !['starting>completed', 'unknown>completed'].includes(e))).toEqual([]);
});

test('打断超时又杀不掉、后来重启确认退出，状态未知的轮次按做完收掉，这条边不在转移表里', async () => {
  const r = rig({ confirmsCancel: false });
  await r.startWorker();
  r.unkillable(true);
  await r.steer('换个做法');
  await expect(r.f.execute('send_steer')).rejects.toThrow('进程组还在');
  await r.f.execute('send_steer');
  watch(r);
  expect(r.f.latest().status).toBe('unknown');
  reconcileLedger({ ledger: r.f.ledger, notify: () => {}, confirmExit: () => true });
  await waitFor(() => r.f.latest().status === 'completed');
  expect(r.rows('SELECT a,b FROM edges')).toEqual([{ a: 'unknown', b: 'completed' }]);
});
