// 真 runner、进程内假工人；看板和元走的工具是真的。
import type { WorkerResult } from '@yuan/shared';
import { taskTools } from '../../src/agent/tools/tasks.ts';
import { present, waitFor } from '../helpers.ts';
import { fixture } from '../m3-fixture.ts';

export function takeoverRig() {
  let round: { fail: (e: Error) => void; end: (r: WorkerResult) => void } | undefined;
  const inputs: { prompt: string }[] = [];
  const f = fixture('normal', async (input) => {
    inputs.push(input);
    input.onSession(input.externalId ?? `s-${inputs.length}`); input.onEvent('init_verified', {});
    input.onEvent('message_chunk', { content: { type: 'text', text: `进度P${inputs.length}完` } });
    let end: (r: WorkerResult) => void = () => {}; let fail: (e: Error) => void = () => {};
    const result = new Promise<WorkerResult>((resolve, reject) => { end = resolve; fail = reject; });
    void result.catch(() => {});
    round = { fail, end };
    return { pid: 0, command: 'fake', result, cancel: async () => end({ stopReason: 'cancelled', lastMessage: '' }), kill: async () => {} };
  });
  for (const name of ['other', 'third']) f.workers.workers[name] = { adapter: 'claude-agent-acp', executable: process.execPath };
  let turn = 0;
  const tool = async (name: string, args: object) => (await present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger: f.ledger, writer: f.writer, workers: f.workers, dataDir: f.d, deviceId: 'mac', turnId: `w3:${++turn}`, threadId: 'thr-main', wake: () => {}, updated: () => {} })
    .find((t) => t.name === name)).execute('x', args)).details as { ok: boolean; ticket_id: string; text: string; code?: string; reason?: string };
  const mine = (id: string, kinds: string[]) => f.effects().find((e) => kinds.includes(e.kind) && e.status === 'pending' && (JSON.parse(e.payload) as { ticketId: string }).ticketId === id);
  const run = async (id: string, ...kinds: string[]) => {
    const e = mine(id, kinds); if (!e) return false;
    await f.runner.execute(e); f.ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id); return true;
  };
  const settle = async (id: string) => { const a = present(f.tickets.latest(id)).id; await waitFor(() => f.runner.settling(a) === null); };
  return { f, inputs, tool, mine, run, settle, current: () => round, clear: () => { round = undefined; } };
}
