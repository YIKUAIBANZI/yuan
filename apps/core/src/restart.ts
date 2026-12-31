import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { platform, type RunCommand } from './platform/index.ts';
import { localStatus } from './status.ts';
import { stopCore, type StopResult } from './stop.ts';

type Result = { exitCode: number; text: string };
export type RestartResult = { kind: 'done'; exitCode: number; text: string } | { kind: 'foreground'; text: string };

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** 合进来的改动带了新依赖、这台机器还没装：锁文件和装好时留的那份不一样。没有锁文件（装给别人的包）不装。 */
export function depsStale(root: string): boolean {
  const want = join(root, 'pnpm-lock.yaml'); const have = join(root, 'node_modules/.pnpm/lock.yaml');
  return existsSync(want) && (!existsSync(have) || readFileSync(want, 'utf8') !== readFileSync(have, 'utf8'));
}

const last = (text: string | undefined) => text?.split('\n').map((l) => l.trim()).filter(Boolean).at(-1);

/** 缺依赖就装上；不用装回 null。 */
export function refreshDeps(root: string): Result | null {
  if (!depsStale(root)) return null;
  const r = platform.proc.runSync('pnpm', ['install', '--frozen-lockfile'], { cwd: root, env: process.env, timeout: 300_000 });
  if (r.status === 0) return { exitCode: 0, text: '新依赖装好了' };
  return { exitCode: 1, text: `新依赖没装上（${last(r.stderr) ?? last(r.stdout) ?? r.error?.message ?? `退出码 ${String(r.status)}`}），没有重启，现在跑着的没动` };
}

/** 看板要不要重新构建：源码（含目录本身，删文件也算改）里最新的比产物新，或者还没有产物。没有源码（装给别人的包）不构建。 */
export function webStale(root: string): boolean {
  const src = join(root, 'apps/web/src');
  if (!existsSync(src)) return false;
  const built = join(root, 'apps/web/dist/index.html');
  if (!existsSync(built)) return true;
  const dirs = [src, join(root, 'packages/shared/src')].filter((d) => existsSync(d));
  const files = [join(root, 'apps/web/index.html'), ...dirs, ...dirs.flatMap((d) => readdirSync(d, { recursive: true }).map((f) => join(d, String(f))))];
  const latest = Math.max(...files.filter((f) => existsSync(f)).map((f) => statSync(f).mtimeMs));
  return latest > statSync(built).mtimeMs;
}

/** 旧了就构建一次，回要印的那一行；不用构建回 null。没构建成照样重启，用上一次的产物。 */
export function refreshWeb(root: string): string | null {
  if (!webStale(root)) return null;
  // 在包目录里跑、--silent：失败时最后一行是构建自己的报错，不是 pnpm 的收尾。
  const r = platform.proc.runSync('pnpm', ['--silent', 'build'], { cwd: join(root, 'apps/web'), env: process.env, timeout: 120_000 });
  if (r.status === 0) return '看板重新构建了';
  return `看板没构建成（${last(r.stderr) ?? last(r.stdout) ?? r.error?.message ?? `退出码 ${String(r.status)}`}），沿用上一次的`;
}

// 先停再交给系统拉起：手动起的 core 占着运行锁时去拉，会每 5 秒空转一次。
// 停之前先把看板构建好：改了前端只要 restart 一下。
export async function restartCore({ dataDir, home, label, run, env, stop = stopCore, status = localStatus, web = () => refreshWeb(ROOT), deps = () => refreshDeps(ROOT), waitMs = 120000, pollMs = 500 }: {
  dataDir: string; home: string; label: string; run: RunCommand; env: NodeJS.ProcessEnv;
  stop?: (dataDir: string) => Promise<StopResult>; status?: (dataDir: string) => Result; web?: () => string | null; deps?: () => Result | null; waitMs?: number; pollMs?: number;
}): Promise<RestartResult> {
  // 依赖没装上就别停：停了新代码也起不来。
  const installed = deps();
  if (installed && installed.exitCode !== 0) return { kind: 'done', ...installed };
  const built = [installed?.text, web()].filter(Boolean).join('\n');
  const stopped = await stop(dataDir);
  const said = built ? `${built}\n${stopped.text}` : stopped.text;
  if (stopped.exitCode !== 0 && !stopped.idle) return { kind: 'done', exitCode: stopped.exitCode, text: said };

  const done = (exitCode: number, text: string): RestartResult => ({ kind: 'done', exitCode, text: `${said}\n${text}` });
  const next = platform.service.relaunch({ dataDir, home, label, env, run });
  if (next.kind !== 'started') return next.kind === 'failed' ? done(1, next.text) : { kind: 'foreground', text: `${said}\n${next.text}` };

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    const now = status(dataDir);
    if (now.exitCode === 0) return done(0, `元已重启，${next.text}（${now.text.match(/进程 \d+/)?.[0] ?? now.text}）`);
  }
  return done(1, `${next.waiting}，${Math.round(waitMs / 1000)} 秒内还没起来；看 ${next.log}`);
}
