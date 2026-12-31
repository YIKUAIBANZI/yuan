import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { discardBranch } from '../../src/ledger/task-files.ts';
import { confirmProcessExit } from '../../src/ledger/reconcile.ts';
import { AcpAdapter } from '../../src/workers/acp-adapter.ts';
import { ensureWorktree, git } from '../../src/workers/worktree.ts';
import { waitFor } from '../helpers.ts';
import { rig } from './ledger-rig.ts';
import { platform } from '../../src/platform/index.ts';

const windows = platform.info.os === 'windows';
const cleanups: (() => void)[] = [];
afterEach(() => { for (const c of cleanups.splice(0).reverse()) c(); });
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-prop-repo-')));
  cleanups.push(() => { rmSync(d, { recursive: true, force: true }); });
  return d;
}
const commit = (cwd: string, message: string) => { git(cwd, ['add', '-A']); git(cwd, ['-c', 'user.name=Fake', '-c', 'user.email=fake@localhost', 'commit', '-m', message]); };

test('核实中途进程被杀，工人的工作区和核实前一样', () => {
  const d = tmp(); const repo = join(d, 'repo'); mkdirSync(repo); git(repo, ['init']);
  writeFileSync(join(repo, 'a.js'), 'old\n'); commit(repo, 'base');
  const tree = ensureWorktree(d, 'tkt-1', 'task', repo);
  writeFileSync(join(tree.cwd, 'a.js'), 'new\n'); writeFileSync(join(tree.cwd, 'b.js'), 'added\n'); writeFileSync(join(tree.cwd, 'a.test.js'), 'test\n'); commit(tree.cwd, 'work');
  const head = git(tree.cwd, ['rev-parse', 'HEAD']);
  const child = join(d, 'verify.ts');
  // 第二次跑测试是改回基线的那一遍，在那一刻硬杀自己。
  writeFileSync(child, `import { verifyCompletion } from ${JSON.stringify(new URL('../../src/workers/completion.ts', import.meta.url).href)};
let n = 0;
await verifyCompletion({ criteria: ['tests_prove'], cwd: ${JSON.stringify(tree.cwd)}, baseline: ${JSON.stringify(tree.baseline)}, branch: ${JSON.stringify(tree.branch)}, ignore: [], testCommand: 'node --test', signal: new AbortController().signal,
  run: async () => { if (++n === 2) process.kill(process.pid, 'SIGKILL'); return { result: 'pass', exitCode: 0, outputTail: '' }; } });
`);
  // Windows 没有信号，硬杀看到的是退出码 1；跑完了的话是 0。
  expect(spawnSync(process.execPath, ['--no-warnings', child], { timeout: 8000 })).toMatchObject(windows ? { status: 1, signal: null } : { signal: 'SIGKILL' });
  // 重启后续跑走的就是这一步。
  ensureWorktree(d, 'tkt-1', 'task', repo, tree);
  expect(git(tree.cwd, ['rev-parse', 'HEAD'])).toBe(head);
  expect(git(tree.cwd, ['status', '--porcelain'])).toBe('');
});

test('排着等开工、要接着某分支做的票，开工前那条分支丢不掉', async () => {
  const r = rig({ onStart: (input, n) => { if (n === 1) { writeFileSync(join(input.cwd, 'work.txt'), 'x'); commit(input.cwd, 'work'); } } });
  await r.startWorker();
  r.rounds[0]?.end();
  await waitFor(() => r.ticket().status === 'ended');
  const branch = r.f.tickets.session(r.f.latest().session_id).branch as string;
  r.f.tickets.dispatch('b', { title: 'B', goal: 'g', repo: r.f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [], continueFrom: { ticket_id: r.id, title: 'task', branch } });
  let discarded = true;
  try { discardBranch(r.f.tickets, r.f.d, r.id); } catch { discarded = false; }
  let failed = '';
  if (discarded) await r.f.execute('start_assignment').catch((error: unknown) => { failed = (error as Error).message; });
  expect(failed).toBe('');
});

const ps = (pid: number) => platform.proc.commandOf(pid) ?? '';
/** 用真适配器起一个第三方工人（脚本入口），拿它记进账本的那两样。 */
async function spawned(script: string) {
  // Windows 不认 shebang，脚本入口带后缀才起得来。
  const d = tmp(); const bin = join(d, windows ? 'auggie.js' : 'auggie');
  writeFileSync(bin, script); chmodSync(bin, 0o755);
  const env = { HOME: d, PATH: [d, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) };
  let seen: { pid: number; command: string } | undefined;
  const adapter = new AcpAdapter({ env, startupTimeoutMs: windows ? 10_000 : 1500 }); // Windows 上查一次进程命令行就要一秒。
  const starting = adapter.start({ adapter: 'acp', agent: 'auggie', executable: bin, cwd: d, env, prompt: 'p', onSpawn: (pid: number, command: string) => { seen = { pid, command }; }, onSession: () => {}, onEvent: () => {}, onPermission: async () => ({ allow: false, reason: '' }) } as never).catch(() => {});
  await waitFor(() => seen !== undefined && ps(seen.pid).includes('node'), 1000);
  const { pid, command } = seen as unknown as { pid: number; command: string };
  const at = { ps: ps(pid), command, exited: confirmProcessExit({ pid, process_command: command, process_group_id: pid } as never, false), alive: process.kill(pid, 0) };
  await starting;
  return at;
}

test('脚本入口的工人进程还活着时不会被判成已退出', async () => {
  const at = await spawned('#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n');
  expect(at.command).toContain('auggie');
  expect(at.alive).toBe(true);
  expect(at.exited).toBe(false);
});
