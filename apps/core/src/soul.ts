// 人设和规矩（SOUL.md、AGENTS.md）：主人没改过就直接读随版本出厂的那份，改过就用他那份，整份算数。
// 底稿 soul/.base/ 记着他是从哪一版改起的，升级时靠它把出厂的新改动并进来。
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TEXT_NAMES, type TextName } from '@yuan/shared';
import { SYSTEM_TIMEZONE } from './config.ts';
import { logFailure } from './log.ts';
import { platform } from './platform/index.ts';

/** 随版本出厂的那套文件。 */
export const FACTORY = fileURLToPath(new URL('../../../config.example/', import.meta.url));

const factoryPath = (name: TextName) => join(FACTORY, 'soul', name);
export const soulPath = (dataDir: string, name: TextName): string => join(dataDir, 'soul', name);
/** 出厂那份写的是 Mac，别的系统上换个说法。 */
const factoryText = (name: TextName): string => {
  const text = readFileSync(factoryPath(name), 'utf8');
  return platform.info.os === 'mac' ? text : text.replace('他的 Mac 上', '他的电脑上');
};
const basePath = (dataDir: string, name: TextName) => join(dataDir, 'soul', '.base', name);

function write(path: string, content: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, content);
  platform.files.rename(`${path}.tmp`, path);
}

export function soulText(dataDir: string, name: TextName): string {
  const own = soulPath(dataDir, name);
  return existsSync(own) ? readFileSync(own, 'utf8') : factoryText(name);
}

/** 主人改的那份落盘；头一次改时留下当时的出厂内容当底稿。 */
export function saveSoul(dataDir: string, name: TextName, content: string): void {
  if (!existsSync(soulPath(dataDir, name))) write(basePath(dataDir, name), factoryText(name));
  write(soulPath(dataDir, name), content);
}

/** 换了版本：出厂的改动并进主人改过的那份，撞了留他的。没有底稿的老文件说不清哪些是他改的，不碰。 */
export function upgradeSoul(dataDir: string): void {
  for (const name of TEXT_NAMES) {
    const own = soulPath(dataDir, name); const base = basePath(dataDir, name);
    if (!existsSync(own) || !existsSync(base)) continue;
    const factory = Buffer.from(factoryText(name));
    if (readFileSync(base).equals(factory)) continue;
    let merged: Buffer;
    try {
      merged = execFileSync('git', ['merge-file', '-p', '--ours', own, base, factoryPath(name)],
        { cwd: dataDir, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, HOME: dataDir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: platform.files.devNull } });
    } catch (error) {
      // 没装命令行工具的 Mac 上 git 只是个垫片，一跑就错：照用他那份，底稿不动，下次启动再并。
      logFailure(dataDir, SYSTEM_TIMEZONE, 'soul_merge_failed', error, { file: name });
      continue;
    }
    if (!merged.equals(factory)) { write(own, merged); write(base, factory); continue; }
    // 并完和出厂一样，就回到跟版本走；原来那两份留在备份里。
    const kept = join(dataDir, 'backups', 'soul', new Date().toISOString().replace(/[-:.]/g, ''));
    mkdirSync(join(kept, '.base'), { recursive: true });
    platform.files.rename(own, join(kept, name));
    platform.files.rename(base, join(kept, '.base', name));
  }
}
