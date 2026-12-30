// 真账本、真 runner、真 git 仓库，只把工人进程换成手里捏着结果的句柄：收工、断线、不理打断都由测试决定先后。
import type { Effect, WorkerHandle, WorkerStart } from '@yuan/shared';
import { fixture } from '../m3-fixture.ts';
import { present, waitFor } from '../helpers.ts';

export type Round = { input: WorkerStart; end: (stopReason?: string) => void; fail: (error: Error) => void };

export function rig(options: { confirmsCancel?: boolean; cancelGraceMs?: number; onStart?: (input: WorkerStart, n: number) => void } = {}) {
  const { confirmsCancel = true, cancelGraceMs = 40, onStart } = options;
  const rounds: Round[] = [];
  let started = 0;
  let stuck = false;
  const f = fixture('cancel', async (input) => {
    onStart?.(input, ++started);
    let resolve!: (r: unknown) => void; let reject!: (e: Error) => void;
    const result = new Promise((yes, no) => { resolve = yes; reject = no; });
    result.catch(() => {});
    rounds.push({ input, end: (stopReason = 'end_turn') => { resolve({ stopReason, lastMessage: '做完了' }); }, fail: reject });
    input.onSpawn(999_999, 'fake-worker');
    input.onSession(input.externalId ?? `ext-${started}`);
    input.onEvent('init_verified', { model: 'm' });
    return { result, cancel: async () => { if (confirmsCancel) resolve({ stopReason: 'cancelled', lastMessage: '' }); }, kill: async () => { reject(new Error('killed')); if (stuck) throw new Error('进程组还在'); } } as unknown as WorkerHandle;
  }, { cancelGraceMs });
  const id = f.ticket.id;
  const ticket = () => present(f.tickets.get(id));
  const rows = <T>(sql: string, ...args: unknown[]) => f.ledger.db.prepare(sql).all(...args) as T[];
  const pending = (kind: Effect['kind']) => f.effects().some((e) => e.kind === kind && e.status === 'pending');
  const startWorker = async () => { await f.execute('start_assignment'); await waitFor(() => f.latest().status === 'running'); };
  const settled = (status: string) => waitFor(() => f.latest().status === status, 3000);
  const steer = async (text: string) => { const { requestSteer } = await import('../../src/ledger/steers.ts'); return requestSteer(f.ledger, { ticketId: id, source: 'router', text, op: `op:${text}` }); };
  /** 进程组杀不掉、也确认不了退出；传 false 是后来确认退出了。重启换了新的 runner 就不算数。 */
  const unkillable = (on: boolean) => {
    stuck = on;
    (f.runner as unknown as { run: { options: { confirmExit: () => boolean } } }).run.options.confirmExit = () => !on;
  };
  return { f, id, rounds, ticket, rows, pending, startWorker, settled, steer, unkillable };
}
/** 票没结束，就得有东西会推着它走，或者它在等主人。 */
export function stranded(r: ReturnType<typeof rig>): boolean {
  if (r.ticket().status === 'ended' || r.ticket().status === 'waiting_user') return false;
  const live = ['queued', 'starting', 'running', 'stop_requested'].includes(r.f.latest().status);
  return !live && !r.f.effects().some((e) => e.status === 'pending' && ['start_assignment', 'resume', 'send_steer', 'send_cancel'].includes(e.kind));
}
