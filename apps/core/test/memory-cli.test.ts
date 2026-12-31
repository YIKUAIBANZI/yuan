import { spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { initDataDir } from '../src/init.ts';
import { fileURLToPath } from 'node:url';

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-memory-cli-')); initDataDir(dataDir);
  const run = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL('../bin/yuan.mjs', import.meta.url)), '--data-dir', dataDir, ...args], { env: { PATH: process.env.PATH, HOME: dataDir }, encoding: 'utf8', timeout: 15000 });
  return { dataDir, run };
}
it('CLI 指定 data-dir 手动整理空流水 noop，不找 key，释放锁', () => {
  const f = fixture(); const result = f.run('consolidate', '--variant', 'verify', '--model', 'router');
  expect(result.status).toBe(0); expect(JSON.parse(result.stdout)).toMatchObject({ status: 'noop' }); expect(existsSync(join(f.dataDir, 'run/core.lock'))).toBe(false);
});
it('CLI 非法 variant/model 返回 2；core 活锁时不启动第二写入者', () => {
  const f = fixture(); expect(f.run('consolidate', '--variant', 'bad').status).toBe(2); expect(f.run('consolidate', '--model', 'bad').status).toBe(2); expect(f.run('doctor', '--variant', 'verify').status).toBe(2);
  writeFileSync(join(f.dataDir, 'run/core.lock'), String(process.pid)); const result = f.run('consolidate');
  expect(result.status).toBe(1); expect(result.stderr).toContain('已有 core'); expect(existsSync(join(f.dataDir, 'ledger.db'))).toBe(false);
});
