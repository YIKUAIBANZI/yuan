import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { dump } from 'js-yaml';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initDataDir } from '../src/init.ts';
import { loadWorkers } from '../src/workers/registry.ts';
import { git } from '../src/workers/worktree.ts';
import { jsonLines, present, waitFor } from './helpers.ts';
import { platform } from '../src/platform/index.ts';
let dir: string; let children: ChildProcess[]; let logs: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yuan-m2-e2e-')); initDataDir(dir); children = []; logs = [];
  const repo = join(dir, 'repo'); mkdirSync(repo); git(repo, ['init']); git(repo, ['-c','user.name=Fake','-c','user.email=fake@example.invalid','commit','--allow-empty','-m','base']);
  const workers = loadWorkers(join(dir, 'config/workers.yaml')); workers.claude = process.execPath;
  writeFileSync(join(dir,'config/workers.yaml'), dump(workers));
});
afterEach(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) { const exit = once(child,'exit'); child.kill('SIGKILL'); await exit; }
  for (const log of logs) if (existsSync(log)) for (const row of jsonLines(log)) if (row.kind === 'env') await waitFor(() => { try { process.kill(row.pid as number,0); return false; } catch { return true; } });
  rmSync(dir, { recursive: true, force: true });
});
function launch(phase: string, scene = 'normal') {
  const log = join(dir, `rpc-${logs.length}.jsonl`); logs.push(log);
  const child = spawn(process.execPath, [fileURLToPath(new URL('./m2-host.ts', import.meta.url)), dir, phase, scene, log], { env: { PATH: process.env.PATH, HOME: dir, VITEST: '1' }, stdio: ['ignore','pipe','pipe'] }); children.push(child);
  const output = { text: '' }; present(child.stdout).on('data',(b: Buffer) => { output.text += b.toString(); }); present(child.stderr).on('data',(b: Buffer) => { output.text += b.toString(); });
  return { child, output, log };
}
function query<T>(sql: string): T { const db = new Database(join(dir,'ledger.db'), { readonly: true }); try { return db.prepare(sql).all() as T; } finally { db.close(); } }
async function kill(child: ChildProcess, signal: NodeJS.Signals) { const exit = once(child,'exit'); child.kill(signal); await exit; }
it('F2 real SIGKILL AFTER Ticket/effect transaction: restart executes exactly one worker and retains one worktree', async () => {
  const seed = launch('seed'); await waitFor(() => seed.output.text.includes('COMMITTED:')); await kill(seed.child,'SIGKILL');
  expect(query("SELECT status FROM effects")).toEqual([{ status: 'pending' }]);
  const run = launch('run'); await waitFor(() => run.output.text.includes('元监听'));
  await waitFor(() => query<{ status: string }[]>('SELECT status FROM assignments')[0]?.status === 'completed');
  expect(query('SELECT kind,status,attempts FROM effects')).toEqual([{ kind: 'start_assignment', status: 'done', attempts: 1 }]);
  expect(jsonLines(run.log).filter((r) => r.method === 'session/new')).toHaveLength(1);
  expect(git(join(dir,'repo'), ['worktree','list','--porcelain']).match(/worktree /g)).toHaveLength(2);
  { const exited = once(run.child,'exit'); await platform.service.requestStop(dir, run.child.pid as number); await exited; } expect(existsSync(join(dir,'run/core.lock'))).toBe(false);
});
it('F3 real SIGKILL while worker running: unknown old Assignment, resume same session/worktree and report', async () => {
  const seed = launch('seed'); await waitFor(() => seed.output.text.includes('COMMITTED:')); await kill(seed.child,'SIGKILL');
  const first = launch('run','silent'); await waitFor(() => first.output.text.includes('元监听'));
  await waitFor(() => query<{ status: string }[]>('SELECT status FROM assignments')[0]?.status === 'running');
  const before = query<{ id: string; cwd: string; external_id: string; baseline: string }[]>('SELECT * FROM sessions')[0];
  await kill(first.child,'SIGKILL');
  const second = launch('run','normal'); await waitFor(() => second.output.text.includes('元监听'));
  await waitFor(() => query<{ status: string }[]>('SELECT status FROM assignments ORDER BY rowid DESC LIMIT 1')[0]?.status === 'completed');
  expect(query('SELECT status FROM assignments ORDER BY rowid')).toEqual([{ status: 'unknown' },{ status: 'completed' }]);
  expect(query<unknown[]>('SELECT * FROM sessions')[0]).toEqual(before);
  expect(jsonLines(second.log).filter((r) => r.method === 'session/new')).toHaveLength(0); expect(jsonLines(second.log).filter((r) => r.method === 'session/resume')).toHaveLength(1);
  expect(query("SELECT source FROM inbound WHERE source='worker'")).toEqual([{ source: 'worker' }]);
  await kill(second.child,'SIGTERM');
});
