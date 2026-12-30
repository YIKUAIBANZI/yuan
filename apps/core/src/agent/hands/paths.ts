import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../../config.ts';
import type { Hands } from '../types.ts';

// 文档的版式跟着代码走，不在数据目录里；元和不带仓库的工人都要读得到。
export const TEMPLATES_DIR = fileURLToPath(new URL('../../../templates', import.meta.url));

/** canRead 那张白名单说给模型听的样子：发文件、填交接单只认这几处，沙盒关着也一样，比 read_file 窄。 */
export const SHARE_DIRS = '桌面、文稿、下载、工作目录和主人另外放开的文件夹';

const expand = (p: string, home: string) => (p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p);

// 不存在的路径取最近的已存在祖先做 realpath，再接回尾巴；这样符号链接逃逸和"写一个还没建的子目录"都判得对。
export function realish(p: string): string {
  const tail: string[] = [];
  let cur = p;
  while (!existsSync(cur) && dirname(cur) !== cur) { tail.unshift(cur.slice(dirname(cur).length + 1)); cur = dirname(cur); }
  return join(realpathSync(cur), ...tail);
}

export function resolveHands(rawDataDir: string, config: Config, rawHome = homedir()): Hands {
  const dataDir = realish(rawDataDir);
  const home = realish(rawHome);
  mkdirSync(join(dataDir, 'workspace'), { recursive: true });
  const exists = (p: string) => existsSync(p) ? [realpathSync(p)] : [];
  const workspace = realpathSync(join(dataDir, 'workspace'));
  const extra = config.hands.write.map((p) => resolve(workspace, expand(p, home))).flatMap(exists);
  const look = config.hands.read.map((p) => resolve(workspace, expand(p, home))).flatMap(exists);
  const read = [...['Desktop', 'Documents', 'Downloads'].flatMap((d) => exists(join(home, d))), workspace, ...exists(join(dataDir, 'memory')), ...exists(join(dataDir, 'skills')), ...exists(TEMPLATES_DIR), ...look, ...extra];
  // 评测留出集：即便 hands.write 放开了 ~/yuan-eval，留出题也读不到。memory/repos 是给工人的仓库经验，比 memory 深，前台读不到。
  const denyRead = [home, dataDir, '/Volumes', '/Library/Keychains', join(home, 'Library/Keychains'), join(dataDir, 'secrets'), join(dataDir, 'memory', 'repos'), join(home, 'yuan-eval/heldout'), '/**/.env*'];
  return { workspace, read, write: [workspace, ...exists(join(dataDir, 'skills')), ...extra], denyRead, home };
}

const inside = (root: string, p: string) => p === root || p.startsWith(root + sep);
// denyRead 里最后一项是 .env* 通配，其余是目录；元自己的 workspace/memory 在 dataDir 下，所以要先看 allow 再看 deny 的"更深者胜"。
function denied(hands: Hands, abs: string, allow = hands.read, roots = hands.denyRead): boolean {
  if (/(^|\/)\.env[^/]*$/.test(abs)) return true;
  const deny = roots.filter((d) => !d.includes('*') && inside(d, abs));
  if (!deny.length) return false;
  const deepest = Math.max(...deny.map((d) => d.length));
  return !allow.some((r) => r.length > deepest && inside(r, abs));
}

export function absolute(hands: Hands, p: string, home = homedir()): string {
  return realish(resolve(hands.workspace, expand(p, home)));
}
export function canRead(hands: Hands, abs: string): boolean {
  return isAbsolute(abs) && !denied(hands, abs) && hands.read.some((r) => inside(r, abs));
}
export function canWrite(hands: Hands, abs: string): boolean {
  return isAbsolute(abs) && !denied(hands, abs) && hands.write.some((r) => inside(r, abs));
}
// 沙盒开关关着：去掉白名单只留黑名单。home 那条只是给白名单兜底，不算黑名单；dataDir 照旧只开白名单里那几处，单写入者不破。
export function canReadOpen(hands: Hands, abs: string): boolean {
  return isAbsolute(abs) && !denied(hands, abs, hands.read, hands.denyRead.filter((d) => d !== hands.home));
}
export function canWriteOpen(hands: Hands, abs: string): boolean {
  return isAbsolute(abs) && !denied(hands, abs, hands.write, hands.denyRead.filter((d) => d !== hands.home));
}
