import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, expect, test } from 'vitest';
import type { Effect, WorkerResult } from '@yuan/shared';
import { watchdogSchema } from '../../src/config.ts';
import { initDataDir } from '../../src/init.ts';
import { Ledger } from '../../src/ledger/db.ts';
import { Tickets } from '../../src/ledger/tickets.ts';
import { Watchdog } from '../../src/watchdog/watchdog.ts';
import { WorkerRunner } from '../../src/workers/runner.ts';
import { testWorkers, waitFor } from '../helpers.ts';
import { product } from './kit.ts';

// 进程早就没了的工人：巡检什么时候插进来都不能替 runner 下结论。
const DEAD = 2147483647;
const d = mkdtempSync(join(tmpdir(), 'yuan-settle-'));
initDataDir(d);
const ledger = new Ledger(d);
const tickets = new Tickets(ledger);
let results: { resolve: (r: WorkerResult) => void; reject: (e: Error) => void } | undefined;
let checking = false; let release = () => {};
const runner = new WorkerRunner({ ledger, dataDir: d, workers: testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath } }), env: { PATH: process.env.PATH, HOME: d },
  emit: () => {}, wakeEffects: () => {}, wakeRouter: () => {}, confirmExit: () => true,
  checkDelivery: async () => { checking = true; await new Promise<void>((r) => { release = r; }); return []; },
  adapter: { start: async (input) => {
    input.onSpawn(DEAD, 'fake-worker'); input.onSession('ext'); input.onEvent('init_verified', {});
    return { pid: DEAD, command: 'fake-worker', result: new Promise<WorkerResult>((resolve, reject) => { results = { resolve, reject }; }), cancel: async () => {}, kill: async () => {} };
  } } });
afterAll(async () => { await runner.close(); ledger.close(); rmSync(d, { recursive: true, force: true }); });
const scan = () => new Watchdog({ ledger, config: watchdogSchema.parse({}), log: () => {}, settling: (id) => runner.settling(id) }).runOnce();
const count = (sql: string, ...args: unknown[]) => (ledger.db.prepare(sql).all(...args)).length;

test('收工过程的任何一拍插进巡检，派工状态都不被改，照常收尾', async () => {
  const ENDS = ['end_turn', 'max_tokens', 'error'] as const;
  const cases = [...product(ENDS, [false, true], [false, true], [false, true])];
  const outcomes = new Map<string, string>();
  const seen = { working: 0, handing: 0, verifying: 0 };
  let n = 0;
  for (const [end, working, handing, verifying] of cases) {
    const label = JSON.stringify({ end, working, handing, verifying });
    const taskDir = join(d, `task-${++n}`); mkdirSync(taskDir);
    const ticket = tickets.dispatch(`d${n}`, { title: `t${n}`, goal: 'g', repo: null, taskDir, worker: 'fake', threadId: 'thr-main', nodeId: 'mac' });
    const id = (tickets.latest(ticket.id) as { id: string }).id;
    const start = ledger.db.prepare("SELECT * FROM effects WHERE status='pending' AND kind='start_assignment' AND json_extract(payload,'$.assignmentId')=?").get(id) as Effect;
    results = undefined; checking = false;
    await runner.execute(start);
    ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(start.id);
    await waitFor(() => results !== undefined);
    const poke = () => { const was = tickets.assignment(id).status; scan(); expect(tickets.assignment(id).status, label).toBe(was); };
    if (working) { expect(runner.settling(id)).toBe('held'); poke(); seen.working++; }
    if (end === 'error') (results as unknown as { reject: (e: Error) => void }).reject(new Error('连接断了'));
    else (results as unknown as { resolve: (r: WorkerResult) => void }).resolve({ stopReason: end, lastMessage: '做完了' });
    // 进程已死、结果还没走到 runner 的那一下。
    if (handing) { poke(); seen.handing++; }
    if (end === 'end_turn') {
      await waitFor(() => checking);
      if (verifying) { expect(runner.settling(id)).toBe('verifying'); poke(); seen.verifying++; }
      release();
    }
    await waitFor(() => runner.settling(id) === null); await delay(0);
    scan();
    expect(count('SELECT 1 FROM watchdog_alerts WHERE assignment_id=?', id), label).toBe(0);
    expect(count('SELECT 1 FROM inbox_items WHERE id=?', `worker-finish:${id}`), label).toBe(0);
    const final = `${tickets.assignment(id).status}/${tickets.get(ticket.id)?.status}/${tickets.get(ticket.id)?.outcome}`;
    expect(final, label).toBe(outcomes.get(end) ?? final);
    outcomes.set(end, final);
  }
  expect(cases).toHaveLength(24);
  expect(seen).toEqual({ working: 12, handing: 12, verifying: 4 });
  expect(outcomes.get('end_turn')).toBe('completed/ended/done');
});
