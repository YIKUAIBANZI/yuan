import { constants, copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { FACTORY, upgradeSoul } from './soul.ts';

export type InitResult = { path: string; status: 'created' | 'exists' };

export function initDataDir(dataDir: string): InitResult[] {
  const results: InitResult[] = [];
  mkdirSync(dataDir, { recursive: true });
  for (const name of ['config', 'archive', 'memory', 'worktrees', 'backups', 'logs', 'run', 'secrets']) {
    const path = join(dataDir, name);
    try {
      mkdirSync(path, name === 'secrets' ? { mode: 0o700 } : undefined);
      results.push({ path, status: 'created' });
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST') || !statSync(path).isDirectory()) {
        throw new Error(`${path}：无法创建目录`, { cause: error });
      }
      results.push({ path, status: 'exists' });
    }
  }
  for (const name of ['yuan.yaml', 'workers.yaml', 'watchdog.yaml']) {
    const path = join(dataDir, 'config', name);
    try {
      // COPYFILE_EXCL 在文件系统层排他创建；不先检查后覆盖已有文件。
      copyFileSync(join(FACTORY, name), path, constants.COPYFILE_EXCL);
      results.push({ path, status: 'created' });
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      results.push({ path, status: 'exists' });
    }
  }
  results.push(...ensureV1Layout(dataDir));
  return results;
}

/** 头一回启动：账本还没有，就按 init 把数据目录建好。账本在、配置不见了是出了事，不拿模板顶上，让启动照旧报错。 */
export function ensureDataDir(dataDir: string): void {
  if (!existsSync(join(dataDir, 'ledger.db'))) initDataDir(dataDir);
}

// v1 的数据目录：工作区、技能、人设。老的数据目录升级时也走这里。人设和规矩不复制进来，主人改过的那份并进新版本的改动。
export function ensureV1Layout(dataDir: string): InitResult[] {
  const results: InitResult[] = [];
  for (const name of ['workspace/inbox', 'workspace/tasks', 'skills', 'soul']) {
    const path = join(dataDir, name);
    const existed = existsSync(path);
    mkdirSync(path, { recursive: true });
    results.push({ path, status: existed ? 'exists' : 'created' });
  }
  upgradeSoul(dataDir);
  return results;
}
