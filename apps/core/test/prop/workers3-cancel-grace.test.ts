import type { WorkerResult } from '@yuan/shared';
import { expect, it, vi } from 'vitest';
import { requestSteer } from '../../src/ledger/steers.ts';
import { present, waitFor } from '../helpers.ts';
import { fixture } from '../m3-fixture.ts';
import { forAll } from './kit.ts';

it('工人几秒内回 cancelled 就不强杀，停止算停成、补充接着原会话送到', async () => {
  let delay = 0; let killed = 0;
  const f = fixture('normal', async (input) => {
    input.onSession(input.externalId ?? 's-1'); input.onEvent('init_verified', {});
    let end: (r: WorkerResult) => void = () => {};
    const result = new Promise<WorkerResult>((resolve) => { end = resolve; });
    return { pid: 0, command: 'fake', result, cancel: async () => { setTimeout(() => end({ stopReason: 'cancelled', lastMessage: '' }), delay); }, kill: async () => { killed++; end({ stopReason: 'killed', lastMessage: '' }); } };
  }, { cancelGraceMs: undefined });
  const seen = { stop: 0, steer: 0, slow: 0 };
  let n = 0;
  // 实测过的慢工人要一秒多；这里放到九秒。
  await forAll((d) => ({ ms: d.bool() ? d.int(0, 1500) : d.int(1500, 9000), how: d.pick(['stop', 'steer'] as const) }), async ({ ms, how }) => {
    delay = ms; killed = 0;
    const id = f.tickets.dispatch(`g${n++}`, { title: 'g', goal: 'g', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] }).id;
    const effect = (kind: string) => present(f.effects().find((e) => e.kind === kind && e.status === 'pending' && (JSON.parse(e.payload) as { ticketId: string }).ticketId === id));
    const run = async (kind: string) => { const e = effect(kind); const out = await f.runner.execute(e); f.ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id); return out; };
    await run('start_assignment');
    const first = present(f.tickets.latest(id));
    if (how === 'stop') f.tickets.cancel(`stop-${id}`, id);
    else requestSteer(f.ledger, { ticketId: id, source: 'card', op: id, text: '补一句' });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let settled = false;
      const out = run(how === 'stop' ? 'send_cancel' : 'send_steer').finally(() => { settled = true; });
      for (let i = 0; i < 400 && !settled; i++) await vi.advanceTimersByTimeAsync(100);
      await out;
    } finally { vi.useRealTimers(); }
    await waitFor(() => f.runner.settling(first.id) === null);
    if (ms > 1500) seen.slow++;
    seen[how]++;
    if (how === 'stop') expect(f.tickets.assignment(first.id).status).toBe('stopped');
    else {
      // 停止之后的强杀是收尾常规；补充打断不该用到它。
      expect(killed).toBe(0);
      expect(f.ledger.db.prepare("SELECT COUNT(*) FROM steers WHERE ticket_id=? AND status='failed'").pluck().get(id)).toBe(0);
      expect(present(f.tickets.latest(id))).toMatchObject({ status: 'queued', session_id: first.session_id });
    }
  }, { runs: 18, seed: 3 });
  expect(seen.slow).toBeGreaterThan(4);
  expect(seen.stop).toBeGreaterThan(3);
  expect(seen.steer).toBeGreaterThan(3);
});
