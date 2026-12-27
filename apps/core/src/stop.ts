import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/** idle：本来就没在跑（退出码照旧非 0，restart 靠它和「停不下来」分开）。 */
export type StopResult = { exitCode: number; text: string; idle?: true };
const alive = (pid: number): 'alive' | 'gone' | 'unknown' => {
  try { process.kill(pid, 0); return 'alive'; }
  catch (error) { return error instanceof Error && 'code' in error && error.code === 'ESRCH' ? 'gone' : 'unknown'; }
};
const lockPid = (file: string): number | null | 'invalid' => {
  let text: string;
  try { text = readFileSync(file, 'utf8'); }
  catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null; return 'invalid'; }
  const pid = Number(text.trim());
  return Number.isSafeInteger(pid) && pid > 0 ? pid : 'invalid';
};
// 只给确认是元的进程发信号：PID 可能被系统复用，不能凭锁文件就杀。
export function looksLikeCore(pid: number): boolean {
  const ps = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
  if (ps.status !== 0 || typeof ps.stdout !== 'string') return false;
  const command = ps.stdout.trim();
  // 认入口脚本名（yuan.mjs / 装成命令的 yuan / 开发时的 cli.ts）加 start 子命令；restart 没装自启时就地前台起，命令行里是 restart。
  return /(?:^|\s)(?:\S*\/)?(?:yuan\.mjs|yuan|cli\.ts)(?:\s|$)/.test(command) && /(?:^|\s)(?:re)?start(?:\s|$)/.test(command);
}
// 读运行锁的 pid 发 SIGTERM，等进程退出、锁释放；没收到确认不说"已停止"。
export async function stopCore(dataDir: string, { timeoutMs = 30000, pollMs = 100, identify = looksLikeCore }: { timeoutMs?: number; pollMs?: number; identify?: (pid: number) => boolean } = {}): Promise<StopResult> {
  const file = join(dataDir, 'run/core.lock');
  const pid = lockPid(file);
  if (pid === null) return { exitCode: 1, text: '元没有在跑（没有运行锁）', idle: true };
  if (pid === 'invalid') return { exitCode: 1, text: '运行锁内容无效，没有发送停止信号' };
  const state = alive(pid);
  if (state === 'gone') return { exitCode: 1, text: '元没有在跑（运行锁是旧的，下次启动会自动接管）', idle: true };
  if (state === 'unknown') return { exitCode: 1, text: '无法确认运行锁里的进程，没有发送停止信号' };
  if (!identify(pid)) return { exitCode: 1, text: `运行锁里的进程 ${pid} 不像是元，没有发送停止信号` };
  try { process.kill(pid, 'SIGTERM'); }
  catch { return { exitCode: 1, text: `无法给进程 ${pid} 发送停止信号` }; }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    if (alive(pid) !== 'gone') continue;
    const now = lockPid(file);
    if (now === null) return { exitCode: 0, text: `元已停止（进程 ${pid} 已退出，运行锁已释放）` };
    if (now === pid) return { exitCode: 1, text: `进程 ${pid} 已退出，但运行锁没有释放；下次启动会自动接管` };
    if (typeof now === 'number' && alive(now) === 'alive') return { exitCode: 1, text: `进程 ${pid} 已退出，但元又被拉起了（新进程 ${now}）` };
    return { exitCode: 1, text: `进程 ${pid} 已退出，但运行锁状态无法确认` };
  }
  return { exitCode: 1, text: `已发送停止信号，${Math.round(timeoutMs / 1000)} 秒内没有确认停下；稍后用 yuan status 再查` };
}
