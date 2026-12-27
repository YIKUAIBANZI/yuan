import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { RunCommand } from './doctor.ts';
import { plistFile } from './launchd.ts';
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
  const r = spawnSync('pnpm', ['install', '--frozen-lockfile'], { cwd: root, env: process.env, encoding: 'utf8', timeout: 300_000 });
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
  const r = spawnSync('pnpm', ['--silent', 'build'], { cwd: join(root, 'apps/web'), env: process.env, encoding: 'utf8', timeout: 120_000 });
  if (r.status === 0) return '看板重新构建了';
  return `看板没构建成（${last(r.stderr) ?? last(r.stdout) ?? r.error?.message ?? `退出码 ${String(r.status)}`}），沿用上一次的`;
}

// 先停再交给 launchd：手动起的 core 占着运行锁时 kickstart，launchd 会每 5 秒空转一次。
// 停之前先把看板构建好：改了前端只要 restart 一下。
export async function restartCore({ dataDir, home, uid, label, run, env, stop = stopCore, status = localStatus, web = () => refreshWeb(ROOT), deps = () => refreshDeps(ROOT), waitMs = 120000, pollMs = 500 }: {
  dataDir: string; home: string; uid: number; label: string; run: RunCommand; env: NodeJS.ProcessEnv;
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
  const foreground = (text: string): RestartResult => ({ kind: 'foreground', text: `${said}\n${text}` });
  const file = plistFile(home, label);
  if (!existsSync(file)) return foreground('没开开机自启，在这个终端里前台启动');
  const parsed = run('plutil', ['-convert', 'json', '-o', '-', file], env);
  if (parsed.status !== 0) return foreground(`开机自启配置读不了（${file}），在这个终端里前台启动`);
  const args = (JSON.parse(parsed.stdout) as { ProgramArguments?: string[] }).ProgramArguments ?? [];
  const at = args.indexOf('--data-dir');
  const plistData = at >= 0 && args[at + 1] !== undefined ? resolve(args[at + 1] as string) : undefined;
  // 别的数据目录的 job 是另一个 core 的，绝不碰。
  if (plistData !== resolve(dataDir)) return foreground(`开机自启管的是另一份数据目录（${plistData ?? '默认目录'}），不动它，在这个终端里前台启动`);

  const target = `gui/${uid}/${label}`;
  const loaded = run('launchctl', ['print', target], env).status === 0;
  const launched = loaded ? run('launchctl', ['kickstart', target], env) : run('launchctl', ['bootstrap', `gui/${uid}`, file], env);
  if (launched.status !== 0) {
    const output = launched.stdout.trim();
    return done(1, `launchctl ${loaded ? 'kickstart' : 'bootstrap'} 失败（退出码 ${String(launched.status)}）${output ? `：${output}` : ''}`);
  }

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    const now = status(dataDir);
    if (now.exitCode === 0) return done(0, `元已重启，由 launchd 管着（${now.text.match(/进程 \d+/)?.[0] ?? now.text}）`);
  }
  return done(1, `launchd 在拉元，${Math.round(waitMs / 1000)} 秒内还没起来；看 ${join(dataDir, 'logs/launchd.err.log')}`);
}
