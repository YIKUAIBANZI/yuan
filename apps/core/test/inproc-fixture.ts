import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, vi } from 'vitest';
import type { Effect, WorkerResult, WorkerStart } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { git } from '../src/workers/worktree.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { initDataDir } from '../src/init.ts';
import { ticketTmpPath } from '../src/workers/sandbox.ts';
import type { runSandboxedTest } from '../src/workers/srt.ts';
import { present, testWorkers, waitFor } from './helpers.ts';
// 进程内假工人：一轮一轮手动推 effect、手动结束，用来走「核实 → 催促 / 补一句 → 再核实」的整条链。
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
export const commit = (cwd: string) => git(cwd, ['-c', 'user.name=Fake', '-c', 'user.email=fake@localhost', 'commit', '--allow-empty', '-m', 'work']);
export function inprocFixture() {
  const d = mkdtempSync(join(tmpdir(), 'yuan-inproc-')); initDataDir(d); const repo = join(d, 'repo'); mkdirSync(repo); git(repo, ['init']); commit(repo);
  const ledger = new Ledger(d); const tickets = new Tickets(ledger); const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const workers = testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath } });
  workers.repo_test_commands = { [repo]: 'fake test' };
  const inputs: WorkerStart[] = []; const results: ((r: WorkerResult) => void)[] = [];
  const runTest = vi.fn<typeof runSandboxedTest>(async () => ({ result: 'pass', exitCode: 0, outputTail: 'ok' }));
  const runner = new WorkerRunner({ ledger, dataDir: d, workers, env: { PATH: process.env.PATH, HOME: d }, runTest, emit: () => {}, wakeEffects: () => {}, wakeRouter: () => {}, confirmExit: () => true, adapter: { start: async (input) => {
    inputs.push(input); input.onSession('fake-session'); input.onEvent('init_verified', {});
    return { pid: 0, command: 'fake', result: new Promise<WorkerResult>((resolve) => { results.push(resolve); }), cancel: async () => {}, kill: async () => {} };
  } } });
  const ticket = tickets.dispatch('dispatch:inproc', { title: 'inproc', goal: 'goal', repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: ['new_commit', 'clean_tree', 'tests_pass'] });
  const latest = () => present(tickets.latest(ticket.id));
  const run = async () => { const e = ledger.db.prepare("SELECT * FROM effects WHERE status='pending' ORDER BY rowid LIMIT 1").get() as Effect; await runner.execute(e); ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id); return e.kind; };
  // 结束这一轮，等到 core 收完尾（核实完，或排好催促）。
  const end = async () => {
    const a = latest(); present(results.at(-1))({ stopReason: 'end_turn', lastMessage: 'done' });
    await waitFor(() => tickets.assignment(a.id).status === 'completed' && (tickets.get(ticket.id)?.status !== 'running' || latest().id !== a.id));
  };
  let turn = 0;
  const steer = async (text: string, ticketId?: string) => (await present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer, workers, dataDir: d, deviceId: 'mac', turnId: `inproc:${++turn}`, threadId: 'thr-main', wake: () => {}, updated: () => {} })
    .find(t => t.name === 'steer_task')).execute('s', { text, ...(ticketId && { ticket_id: ticketId }) })).details as Record<string, unknown>;
  cleanup.push(async () => { await runner.close(); ledger.close(); rmSync(ticketTmpPath(ticket.id), { recursive: true, force: true }); rmSync(d, { recursive: true, force: true }); });
  return { d, ledger, tickets, ticket, inputs, runTest, latest, run, end, steer };
}
