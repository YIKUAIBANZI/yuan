import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SteerAction } from '@yuan/shared';
import { platform } from '../platform/index.ts';

// open 档工人不进沙盒，地板动作靠 PATH 最前面的同名垫片拦（shims/floor.sh）。
const SCRIPT = fileURLToPath(new URL('./shims/floor.sh', import.meta.url));
const SHIMMED = ['git', 'gh', 'npm', 'pnpm', 'yarn', 'npx', 'vercel', 'wrangler', ...platform.shell.vaultTools, 'ssh', 'scp', 'sftp', 'rsync'];
export type FloorShims = { dir: string; envFile: string };

export function installFloorShims(dataDir: string): FloorShims {
  const dir = join(dataDir, 'run', 'shims');
  const inBash = platform.shell.installShims({ dir, script: SCRIPT, names: SHIMMED });
  // Claude Code 的 Bash 先 source 登录 shell 的快照（path_helper 会把垫片挪到 /usr/bin 后面），再 source 这个文件。
  const envFile = join(dataDir, 'run', 'shims.env');
  writeFileSync(envFile, `export PATH="${inBash}:$PATH"\n`);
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
