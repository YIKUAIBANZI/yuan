import { homedir } from 'node:os';
import { join } from 'node:path';
import { BUNDLED_CLI, CORE_ENTRY } from './launchd.ts';

export const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
// 这些字符在 shell 里不用引号；~ 只在不加引号时展开，所以有别的字符就整条加引号、不写 ~。
const PLAIN = /^[A-Za-z0-9_@%+=:,./-]+$/;
function shellPath(path: string, home: string): string {
  if (!PLAIN.test(path)) return shellQuote(path);
  if (PLAIN.test(home) && path.startsWith(`${home}/`)) return `~${path.slice(home.length)}`;
  return path;
}

/** 给人照着跑的命令：从哪个目录跑都通，并且指向这个 core 的数据目录。装在 app 里的那份走包里的 yuan 脚本，那台机器不一定有 node。规则和 Yuan.swift 的 yuanCommand 对齐。 */
export function yuanCommand(dataDir: string, args: string, home = homedir(), cli = BUNDLED_CLI): string {
  const dir = dataDir === join(home, 'yuan-data') ? '' : ` --data-dir ${shellPath(dataDir, home)}`;
  return `${cli ? shellPath(cli, home) : `node ${shellPath(CORE_ENTRY, home)}`}${dir} ${args}`;
}
