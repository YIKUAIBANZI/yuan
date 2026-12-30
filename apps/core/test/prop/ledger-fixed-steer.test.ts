import { afterAll, expect, test } from 'vitest';
import { taskTools } from '../../src/agent/tools/tasks.ts';
import { bare } from './ledger-inv2-rig.ts';
import { forAll, product } from './kit.ts';

const b = bare();
afterAll(() => { b.close(); });
const tickets = ['甲', '乙', '丙'].map((title) => b.plain(title));
const tool = taskTools({
  ledger: b.ledger, writer: { toolSummary() {} } as never, workers: { workers: {} } as never, status: {} as never, dataDir: b.dir, deviceId: 'mac',
  turnId: 'turn', threadId: 'thr-main', wake: () => {}, updated: () => {},
}).find((t) => t.name === 'steer_task') as ReturnType<typeof taskTools>[number];

const TICKET = ['open', 'running', 'waiting_user', 'ended'] as const;
const ROUND = ['queued', 'starting', 'running', 'stop_requested', 'unknown', 'completed', 'stopped', 'failed'] as const;
type State = readonly [typeof TICKET[number], typeof ROUND[number]];
const STATES: State[] = [...product(TICKET, ROUND)];
const LIVE: readonly string[] = ['queued', 'starting', 'running', 'stop_requested'];
let call = 0;

test('省略票号时有工人在跑就只从在跑的里挑，否则从全部没结束的里挑', async () => {
  const hit = { landed: 0, ambiguous: 0, none: 0, preferred: 0 };
  const check = async (states: State[]) => {
    b.ledger.db.exec('SAVEPOINT example');
    try {
      tickets.forEach((t, i) => {
        const [status, round] = states[i] ?? ['ended', 'completed'];
        b.run('UPDATE tickets SET status=? WHERE id=?', status, t.id);
        b.run('UPDATE assignments SET status=?,ended_at=? WHERE ticket_id=?', round, LIVE.includes(round) ? null : '2026-12-01T00:00:00Z', t.id);
      });
      const open = states.flatMap(([status, round], i) => status === 'ended' ? [] : [{ id: tickets[i]?.id as string, live: LIVE.includes(round) }]);
      const live = open.filter((t) => t.live);
      const want = (live.length ? live : open).map((t) => t.id);
      const got = (await tool.execute(`c${++call}`, { text: '改名' })).details as { code?: unknown; ticket_id?: string; candidates?: { id: string }[] };
      if (want.length === 1) { hit.landed++; expect(got.ticket_id).toBe(want[0]); if (open.length > 1) hit.preferred++; }
      else if (want.length) { hit.ambiguous++; expect([got.code, got.candidates?.map((c) => c.id)]).toEqual(['ambiguous', want]); }
      else { hit.none++; expect(got.code).toBe('no_task'); }
      expect(b.all('SELECT 1 FROM steers')).toHaveLength(want.length === 1 ? 1 : 0);
    } finally { b.ledger.db.exec('ROLLBACK TO example'); b.ledger.db.exec('RELEASE example'); }
  };
  let pairs = 0;
  for (const pair of product(STATES, STATES)) { await check(pair); pairs++; }
  expect(pairs).toBe(32 * 32);
  await forAll((d) => [d.pick(STATES), d.pick(STATES), d.pick(STATES)], check, { runs: 200 });
  for (const n of Object.values(hit)) expect(n).toBeGreaterThan(50);
});
