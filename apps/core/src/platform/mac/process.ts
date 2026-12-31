import { spawn, spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { FILTERS } from '../filters.ts';
import type { Child, LaunchOptions, ProcessPort } from '../types.ts';

function groupExists(pgid: number): boolean {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) throw new Error('工人进程组编号无效');
  try { process.kill(-pgid, 0); return true; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    // macOS：组里只剩未回收的僵尸时 killpg 回 EPERM。按"仍存在"处理，等回收后变 ESRCH；超时仍判失败。
    if (code === 'EPERM') return true;
    throw error;
  }
}
function signal(pgid: number, sig: NodeJS.Signals): void {
  try { process.kill(-pgid, sig); }
  catch (error) { const code = (error as NodeJS.ErrnoException).code; if (code !== 'ESRCH' && code !== 'EPERM') throw error; }
}
// 即使组长已退出，也必须清理仍活着的后代；确认整组消失后才返回。
async function terminate(pgid: number, graceMs = 300): Promise<void> {
  if (!groupExists(pgid)) return;
  signal(pgid, 'SIGTERM');
  const end = performance.now() + graceMs;
  while (groupExists(pgid) && performance.now() < end) await delay(10);
  if (!groupExists(pgid)) return;
  signal(pgid, 'SIGKILL');
  const deadline = performance.now() + 1000;
  while (groupExists(pgid) && performance.now() < deadline) await delay(10);
  if (groupExists(pgid)) throw new Error('无法确认工人进程组已退出');
}
function terminateSync(pgid: number): void {
  if (!groupExists(pgid)) return;
  signal(pgid, 'SIGTERM');
  const end = performance.now() + 300;
  while (groupExists(pgid) && performance.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  if (groupExists(pgid)) signal(pgid, 'SIGKILL');
}

function killWorking(pgid: number): void {
  const all = spawnSync('/bin/ps', ['-o', 'pid=,ucomm=', '-g', String(pgid)], { encoding: 'utf8' }).stdout.trim().split('\n').map((line) => line.trim().split(/\s+/));
  const downstream = fedByPipe(all.filter(([, name = '']) => FILTERS.has(name)).map(([pid = '']) => pid));
  for (const [pid = ''] of all) {
    if (pid && !downstream.has(pid)) try { process.kill(Number(pid), 'SIGKILL'); } catch { /* 已经退了 */ }
  }
}
// `tail -f x | tail -40` 里前一个 tail 才是在干活的：光看名字分不出，要看标准输入接没接着管道。
function fedByPipe(pids: string[]): Set<string> {
  if (!pids.length) return new Set();
  const out = spawnSync('/usr/sbin/lsof', ['-a', '-p', pids.join(','), '-d', '0', '-F', 'pt'], { encoding: 'utf8' }).stdout;
  return new Set([...out.matchAll(/^p(\d+)\nf0\ntPIPE$/gm)].map((m) => m[1] as string));
}

// ps 没有这个进程时以 1 退出、什么都不印。
const ps = (field: string, pid: number, env?: NodeJS.ProcessEnv) => spawnSync('/bin/ps', ['-o', `${field}=`, '-p', String(pid)], { encoding: 'utf8', timeout: 1000, ...(env && { env }) });
function commandOf(pid: number): string | null {
  const r = ps('command', pid);
  return r.status === 0 ? r.stdout.trim() : r.status === 1 ? '' : null;
}

export const proc: ProcessPort = {
  warm() {},
  startGroup: <In extends 'pipe' | 'ignore'>(command: string, args: string[], options: LaunchOptions<In>) => spawn(command, args, { ...options, detached: true }) as unknown as Child<In>,
  run: <In extends 'pipe' | 'ignore'>(command: string, args: string[], options: LaunchOptions<In>) => spawn(command, args, options) as unknown as Child<In>,
  direct: (command, args) => ({ command, args }),
  runSync: (command, args, options) => spawnSync(command, args, { ...options, encoding: 'utf8' }),
  exists: groupExists,
  terminate,
  terminateSync,
  kill(group) { try { process.kill(-group, 'SIGKILL'); } catch { /* 组已经没了 */ } },
  killWorking,
  commandOf,
  startedAt(pid) {
    const r = ps('lstart', pid, { ...process.env, LC_ALL: 'C', TZ: 'UTC' });
    if (r.error) throw r.error;
    return r.stdout.trim();
  },
  portHolders(port) {
    // p 是进程号，c 是程序名。没人占时 lsof 以 1 退出、什么都不印。
    const r = spawnSync('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fpc'], { encoding: 'utf8', timeout: 5000 });
    if (r.status === null) return null;
    return [...r.stdout.matchAll(/^p(\d+)\n(?:c(.+))?/gm)].map((m) => ({ pid: Number(m[1]), name: m[2] ?? '' }));
  },
};
