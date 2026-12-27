import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { filesTools } from '../src/agent/hands/files.ts';
import { call, handsEnv } from './hands-fixture.ts';

const { dataDir, env } = handsEnv();
const tools = filesTools(env);
const ws = join(dataDir, 'workspace');
const outside = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-files-out-')));

it('workspace 里写了能读回来，不存在的子目录自动建', async () => {
  await call(tools, 'write_file', { path: 'a/b/c.txt', content: '你好' });
  expect(readFileSync(join(ws, 'a/b/c.txt'), 'utf8')).toBe('你好');
  expect(await call(tools, 'read_file', { path: 'a/b/c.txt' })).toContain('你好');
});

it('桌面能读不能写，记忆目录能读不能写', async () => {
  mkdirSync(join(dataDir, 'memory'), { recursive: true });
  writeFileSync(join(dataDir, 'memory', 'm.md'), '记忆');
  expect(await call(tools, 'read_file', { path: join(dataDir, 'memory', 'm.md') })).toContain('记忆');
  await expect(call(tools, 'write_file', { path: join(dataDir, 'memory', 'm.md'), content: 'x' })).rejects.toThrow('不在可写范围');
  await expect(call(tools, 'write_file', { path: join(homedir(), 'Desktop', 'yuan-nope.txt'), content: 'x' })).rejects.toThrow('不在可写范围');
});

it('范围外读写都拒，符号链接逃不出去', async () => {
  writeFileSync(join(outside, 's.txt'), 'secret');
  await expect(call(tools, 'read_file', { path: join(outside, 's.txt') })).rejects.toThrow('不在能读的范围');
  await expect(call(tools, 'write_file', { path: join(outside, 'w.txt'), content: 'x' })).rejects.toThrow('不在可写范围');
  symlinkSync(outside, join(ws, 'link'));
  await expect(call(tools, 'write_file', { path: 'link/w.txt', content: 'x' })).rejects.toThrow('不在可写范围');
  await expect(call(tools, 'read_file', { path: 'link/s.txt' })).rejects.toThrow('不在能读的范围');
  expect(existsSync(join(outside, 'w.txt'))).toBe(false);
});

it('.env 和数据目录里的 secrets 读不了', async () => {
  writeFileSync(join(ws, '.env'), 'K=1');
  mkdirSync(join(dataDir, 'secrets'), { recursive: true });
  writeFileSync(join(dataDir, 'secrets', 'k'), 'v');
  await expect(call(tools, 'read_file', { path: '.env' })).rejects.toThrow('不在能读的范围');
  await expect(call(tools, 'read_file', { path: join(dataDir, 'secrets', 'k') })).rejects.toThrow('不在能读的范围');
});
