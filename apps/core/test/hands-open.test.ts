import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { bashTool } from '../src/agent/hands/bash.ts';
import { filesTools } from '../src/agent/hands/files.ts';
import { call, handsEnv } from './hands-fixture.ts';
import { slashed } from '../src/platform/paths.ts';

// 沙盒开关关着时元自己的手：bash 直接跑，读写只剩黑名单；地板和数据目录的单写入者照旧。
const { dataDir, env } = handsEnv({ sandbox: false });
const bash = [bashTool(env)];
const files = filesTools(env);
const outside = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-hands-open-')));

it('bash 能写系统临时目录等 workspace 以外的地方', async () => {
  const out = await call(bash, 'bash', { command: `echo hi > '${slashed(outside)}/x' && cat '${slashed(outside)}/x'` });
  expect(out).toContain('hi');
  expect(readFileSync(join(outside, 'x'), 'utf8')).toBe('hi\n');
});

it('git push、发布、碰凭据照旧被地板拦下', async () => {
  await expect(call(bash, 'bash', { command: 'git push origin main' })).rejects.toThrow('要往外推');
  await expect(call(bash, 'bash', { command: 'npm publish' })).rejects.toThrow('要往外推');
  await expect(call(bash, 'bash', { command: 'security find-generic-password -s x' })).rejects.toThrow('凭据');
});

it('read_file 读得了家目录以外的普通文件，.env 和 secrets 仍读不了', async () => {
  writeFileSync(join(outside, 'r.txt'), '普通');
  expect(await call(files, 'read_file', { path: join(outside, 'r.txt') })).toContain('普通');
  writeFileSync(join(outside, '.env'), 'K=1');
  await expect(call(files, 'read_file', { path: join(outside, '.env') })).rejects.toThrow('不在能读的范围');
  mkdirSync(join(dataDir, 'secrets'), { recursive: true });
  writeFileSync(join(dataDir, 'secrets', 'k'), 'v');
  await expect(call(files, 'read_file', { path: join(dataDir, 'secrets', 'k') })).rejects.toThrow('不在能读的范围');
});

it('write_file 写得了 workspace 以外的普通位置，写不了数据目录的账本', async () => {
  await call(files, 'write_file', { path: join(outside, 'w.txt'), content: '写入' });
  expect(readFileSync(join(outside, 'w.txt'), 'utf8')).toBe('写入');
  await expect(call(files, 'write_file', { path: join(dataDir, 'ledger.db'), content: 'x' })).rejects.toThrow('不在可写范围');
  expect(existsSync(join(dataDir, 'ledger.db'))).toBe(false);
});
