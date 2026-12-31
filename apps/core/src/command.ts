import { homedir } from 'node:os';
import { join } from 'node:path';
import { BUNDLED_CLI, CORE_ENTRY } from './platform/entry.ts';
import { platform } from './platform/index.ts';

export { shellQuote } from './platform/quote.ts';

/** 给人照着跑的命令：从哪个目录跑都通，并且指向这个 core 的数据目录。装在 app 里的那份走包里的 yuan 脚本，那台机器不一定有 node。规则和 Yuan.swift 的 yuanCommand 对齐。 */
export function yuanCommand(dataDir: string, args: string, home = process.env.HOME ?? homedir(), cli = BUNDLED_CLI): string {
  const words = [...(cli ? [cli] : ['node', CORE_ENTRY]), ...(dataDir === join(home, 'yuan-data') ? [] : ['--data-dir', dataDir])];
  return `${platform.service.typed(words, home)} ${args}`;
}
