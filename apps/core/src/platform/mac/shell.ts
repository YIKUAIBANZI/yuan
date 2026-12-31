import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readlinkSync, renameSync, statSync, symlinkSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { ShellPort } from '../types.ts';

const runnable = (path: string): boolean => {
  try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
};

// /usr/bin/git 是 xcrun 垫片，沙盒禁 /var/folders 时每次往 stderr 打假错误，会误导工人（第 70 条）。
// 只插在 /usr/bin 之前：替换垫片，不盖过 Homebrew，也不放宽沙盒。
export function pathWithoutXcrunShim(path: string, developerDir: string | null, exists: (file: string) => boolean = existsSync): string {
  if (!developerDir || !exists(join(developerDir,'usr/bin/git'))) return path;
  const dirs = path.split(':'); const bin = join(developerDir,'usr/bin'); const at = dirs.indexOf('/usr/bin');
  if (at < 0 || dirs.includes(bin)) return path;
  dirs.splice(at,0,bin); return dirs.join(':');
}
let developerDirCache: string | null | undefined;
function developerDir(): string | null {
  if (developerDirCache !== undefined) return developerDirCache;
  // 没装开发者工具时 xcode-select 回非零，不需要换 git。
  try { developerDirCache = execFileSync('/usr/bin/xcode-select',['-p'],{ encoding: 'utf8', stdio: ['ignore','pipe','ignore'] }).trim() || null; } catch { developerDirCache = null; }
  return developerDirCache;
}

export const shell: ShellPort = {
  bash: () => '/bin/bash',
  sh: () => '/bin/sh',
  env: (env) => env,
  python: 'python3',
  workerNote: '',
  bashNote: '这台机器没有 timeout 命令，用这个参数。',
  escapes: (next, quoted) => !quoted || '"\\$`'.includes(next),
  find(command, dirs) {
    if (isAbsolute(command)) return runnable(command) ? command : undefined;
    return command.includes('/') ? undefined : dirs.map((dir) => join(dir, command)).find(runnable);
  },
  extraDirs: (home) => [...(home ? ['.local/bin', '.npm-global/bin', '.bun/bin', '.cargo/bin', '.openclaw/bin'].map((d) => join(home, d)) : []), '/opt/homebrew/bin', '/usr/local/bin'],
  inApp: () => undefined,
  workerPath: (path) => pathWithoutXcrunShim(path, developerDir()),
  envKeys: [],
  // 同名软链指向脚本；子进程的 PATH 里不一定有合适的 node，脚本用 .node 这个软链。每次启动对一遍，已对的不动，代码目录挪了就换成新位置。
  installShims({ dir, script, names }) {
    mkdirSync(dir, { recursive: true });
    for (const [name, target] of [...names.map((n) => [n, script] as const), ['.node', process.execPath] as const]) {
      const link = join(dir, name);
      if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(link) === target) continue;
      const tmp = `${link}.${process.pid}`;
      symlinkSync(target, tmp);
      renameSync(tmp, link);
    }
    return dir;
  },
  vaultTools: ['security'],
  shimsClaude: false,
};
