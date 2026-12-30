// 在进程里扮工人：每一轮怎么结束由测试说了算，账本、runner、收尾都是真的。
import type { WorkerResult, WorkerStart } from '@yuan/shared';
import { FinalWorkerMessage } from '../../src/workers/question.ts';
import { fixture } from '../m3-fixture.ts';
import { present, waitFor } from '../helpers.ts';

export type Round = { input: WorkerStart; end: (result?: Partial<WorkerResult>) => void; fail: (error: Error) => void };

/** 像适配器那样把分块拼成最终消息。 */
export function said(chunks: string[]): Pick<WorkerResult, 'lastMessage' | 'rawLastMessage' | 'hasUnmarkedQuestion'> {
  const m = new FinalWorkerMessage(); for (const c of chunks) m.append(c);
  return { lastMessage: m.text(), rawLastMessage: m.rawText(), hasUnmarkedQuestion: m.hasUnmarkedQuestion() };
}

export function rig(onRound: (round: Round, n: number) => void = () => {}, model: (input: WorkerStart) => string | null = (input) => input.model ?? null) {
  const rounds: Round[] = [];
  const f = fixture('normal', async (input) => {
    let end: Round['end'] = () => {}; let fail: Round['fail'] = () => {};
    const result = new Promise<WorkerResult>((resolve, reject) => {
      end = (r = {}) => resolve({ stopReason: 'end_turn', lastMessage: '做完了。', ...r }); fail = reject;
    });
    void result.catch(() => {});
    const round = { input, end, fail }; rounds.push(round);
    input.onSession(input.externalId ?? `s-${rounds.length}`);
    input.onEvent('init_verified', { model: model(input) });
    onRound(round, rounds.length);
    return { pid: 0, command: 'fake', result, cancel: async () => end({ stopReason: 'cancelled', lastMessage: '' }), kill: async () => {} };
  });
  const effect = (kind: string, ticketId: string) => f.effects().find((e) => e.kind === kind && e.status === 'pending' && (JSON.parse(e.payload) as { ticketId: string }).ticketId === ticketId);
  /** 跑掉这张票的一个待办效果。 */
  const run = async (kind: string, ticketId = f.ticket.id) => {
    const e = present(effect(kind, ticketId));
    const out = await f.runner.execute(e);
    f.ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id);
    return out;
  };
  const settled = async (ticketId = f.ticket.id) => {
    const id = present(f.tickets.latest(ticketId)).id;
    await waitFor(() => f.runner.settling(id) === null);
  };
  /** 把这张票排着的审批、拒绝、补话、续跑按先后跑完。 */
  const drain = async (ticketId = f.ticket.id) => {
    for (let i = 0; i < 20; i++) {
      // 决定先全部落地，再送话、再续跑。
      const next = [['execute_approval', 'reject_permission'], ['send_steer'], ['resume']].map((kinds) => f.effects().find((e) => kinds.includes(e.kind) && e.status === 'pending' && (JSON.parse(e.payload) as { ticketId: string }).ticketId === ticketId)).find(Boolean);
      if (!next) return;
      await run(next.kind, ticketId);
      if (next.kind === 'resume') return;
    }
    throw new Error('效果停不下来');
  };
  const dispatch = (op: string) => f.tickets.dispatch(op, { title: op, goal: 'goal', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  return { ...f, f, rounds, effect, run, settled, dispatch, drain };
}
