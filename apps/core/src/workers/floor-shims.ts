import { lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SteerAction } from '@yuan/shared';

// open 档工人不进沙盒，地板动作靠 PATH 最前面的同名垫片拦（shims/floor.sh）。
const SCRIPT = fileURLToPath(new URL('./shims/floor.sh', import.meta.url));
const SHIMMED = ['git', 'gh', 'npm', 'pnpm', 'yarn', 'npx', 'vercel', 'wrangler', 'security', 'ssh', 'scp', 'sftp', 'rsync'];
// 工人的 PATH 里不一定有合适的 node，floor.sh 用这个软链跑 remote.ts。
const LINKS = [...SHIMMED.map((name) => [name, SCRIPT] as const), ['.node', process.execPath] as const];
export type FloorShims = { dir: string; envFile: string };

/** 每次启动对一遍软链，已对的不动；代码目录挪了就换成新位置。 */
export function installFloorShims(dataDir: string): FloorShims {
  const dir = join(dataDir, 'run', 'shims');
  mkdirSync(dir, { recursive: true });
  for (const [name, target] of LINKS) {
    const link = join(dir, name);
    if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(link) === target) continue;
    const tmp = `${link}.${process.pid}`;
    symlinkSync(target, tmp);
    renameSync(tmp, link);
  }
  // Claude Code 的 Bash 先 source 登录 shell 的快照（path_helper 会把垫片挪到 /usr/bin 后面），再 source 这个文件；工人进程本身的 PATH 不放垫片，它自己要用 security 读钥匙串。
  const envFile = join(dataDir, 'run', 'shims.env');
  writeFileSync(envFile, `export PATH="${dir}:$PATH"\n`);
  return { dir, envFile };
}

// 垫片记的类别换成 classifyDenied 认得的命令，好让完成判断、推送卡和汇报照旧按 request 归类。
const CANONICAL: Record<string, string> = { push: 'git push', merge: 'git merge', publish: 'npm publish', deploy: 'npm run deploy', external_send: 'gh pr create', credentials: 'security' };
export type FloorHit = { action: SteerAction; request: unknown; command: string };

/** 读走这一轮垫片拦下的命令，读完清空，下一轮不重记。 */
export function takeFloorLog(file: string): FloorHit[] {
  if (!lstatSync(file, { throwIfNoEntry: false })) return [];
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  writeFileSync(file, '');
  return lines.flatMap((line) => {
    const tab = line.indexOf('\t');
    const action = line.slice(0, tab);
    const canonical = Object.hasOwn(CANONICAL, action) ? CANONICAL[action] : undefined;
    return tab > 0 && canonical ? [{ action: action as SteerAction, request: { toolCall: { name: 'Bash', rawInput: { command: canonical } } }, command: line.slice(tab + 1) }] : [];
  });
}
