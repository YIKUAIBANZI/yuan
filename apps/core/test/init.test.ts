import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initDataDir } from '../src/init.ts';
import { platform } from '../src/platform/index.ts';

let home: string;
let dataDir: string;
const templates = fileURLToPath(new URL('../../../config.example/', import.meta.url));

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'yuan-init-'));
  vi.stubEnv('HOME', home);
  dataDir = join(home, '中文 数据目录');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it('首次初始化原样复制模板，创建所需空目录，不生成未来里程碑文件', () => {
  const results = initDataDir(dataDir);
  expect(results).toHaveLength(15);
  expect(results.every((r) => r.status === 'created')).toBe(true);
  expect(results.map((r) => r.path)).toContain(join(dataDir, 'config', 'yuan.yaml'));
  for (const file of ['yuan.yaml', 'workers.yaml', 'watchdog.yaml']) {
    expect(readFileSync(join(dataDir, 'config', file))).toEqual(readFileSync(join(templates, file)));
  }
  expect(readFileSync(join(dataDir, 'config', 'yuan.yaml'), 'utf8')).toContain('name: 元');
  // 人设和规矩跟着版本走，不复制。
  expect(readdirSync(join(dataDir, 'soul'))).toEqual([]);
  for (const dir of ['workspace/inbox', 'workspace/tasks', 'skills']) expect(statSync(join(dataDir, dir)).isDirectory()).toBe(true);
  expect(readdirSync(dataDir).sort()).toEqual(['archive', 'backups', 'config', 'logs', 'memory', 'run', 'secrets', 'skills', 'soul', 'workspace', 'worktrees']);
  expect(readdirSync(join(dataDir, 'config')).sort()).toEqual(['watchdog.yaml', 'workers.yaml', 'yuan.yaml']);
  for (const dir of ['archive', 'memory', 'worktrees', 'backups', 'logs', 'run', 'secrets']) {
    expect(statSync(join(dataDir, dir)).isDirectory()).toBe(true);
    expect(readdirSync(join(dataDir, dir))).toEqual([]);
  }
  expect(platform.files.sealed(statSync(join(dataDir, 'secrets')), 0o700)).toBe(true);
  expect(existsSync(join(dataDir, 'ledger.db'))).toBe(false);
});

it('重复运行不覆盖手改文件，只补缺失文件和目录', () => {
  initDataDir(dataDir);
  const configPath = join(dataDir, 'config', 'yuan.yaml');
  writeFileSync(configPath, '# 手改的配置\n');
  const before = statSync(configPath).mtimeMs;
  expect(initDataDir(dataDir).every((r) => r.status === 'exists')).toBe(true);
  expect(readFileSync(configPath, 'utf8')).toBe('# 手改的配置\n');
  expect(statSync(configPath).mtimeMs).toBe(before);
  rmSync(join(dataDir, 'logs'), { recursive: true });
  const results = initDataDir(dataDir);
  expect(results.filter((r) => r.status === 'created').map((r) => r.path)).toEqual([join(dataDir, 'logs')]);
  expect(readFileSync(configPath, 'utf8')).toBe('# 手改的配置\n');
});

it('路径被普通文件占用时明确失败', () => {
  initDataDir(dataDir);
  rmSync(join(dataDir, 'run'), { recursive: true });
  writeFileSync(join(dataDir, 'run'), 'occupied');
  expect(() => initDataDir(dataDir)).toThrow(join(dataDir, 'run'));
});
