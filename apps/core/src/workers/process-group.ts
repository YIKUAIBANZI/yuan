import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';

export function processGroupExists(pgid: number): boolean {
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
export async function terminateProcessGroup(pgid: number, graceMs = 300): Promise<void> {
  if (!processGroupExists(pgid)) return;
  signal(pgid, 'SIGTERM');
  const end = performance.now() + graceMs;
  while (processGroupExists(pgid) && performance.now() < end) await delay(10);
  if (!processGroupExists(pgid)) return;
  signal(pgid, 'SIGKILL');
  const deadline = performance.now() + 1000;
  while (processGroupExists(pgid) && performance.now() < deadline) await delay(10);
  if (processGroupExists(pgid)) throw new Error('无法确认工人进程组已退出');
}
export function terminateProcessGroupSync(pgid: number): void {
  if (!processGroupExists(pgid)) return;
  signal(pgid, 'SIGTERM');
  const end = performance.now() + 300;
  while (processGroupExists(pgid) && performance.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  if (processGroupExists(pgid)) signal(pgid, 'SIGKILL');
}

// 命令超时用。模型爱写 `npm test | tail -40`：连 tail 一起杀，它攒着的输出就丢了，模型不知道卡在哪。
// 先杀别的，管道断了 tail 自己会吐完；FLUSH_MS 之后再杀整组。
export const FLUSH_MS = 1000;
const FILTERS = new Set(['tail', 'head', 'grep', 'sed', 'awk', 'cut', 'sort', 'uniq', 'wc', 'tr', 'cat', 'tee']);
export function killWorking(pgid: number): void {
  for (const line of spawnSync('/bin/ps', ['-o', 'pid=,ucomm=', '-g', String(pgid)], { encoding: 'utf8' }).stdout.trim().split('\n')) {
    const [pid = '', name = ''] = line.trim().split(/\s+/);
    if (pid && !FILTERS.has(name)) try { process.kill(Number(pid), 'SIGKILL'); } catch { /* 已经退了 */ }
  }
}
