import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { sendFileTool } from '../src/agent/hands/send-file.ts';
import { call, handsEnv } from './hands-fixture.ts';

it('范围内的文件交给 attach，回复里说会发出', async () => {
  const { dataDir, env, attached } = handsEnv({ via: 'telegram' });
  writeFileSync(join(dataDir, 'workspace', 'r.txt'), 'x');
  const msg = await call([sendFileTool(env)], 'send_file', { path: 'r.txt' });
  expect(attached).toEqual([join(dataDir, 'workspace', 'r.txt')]);
  expect(msg).toContain('会随回复发出：r.txt');
});

it('微信发不了文件：回复里附路径（文件仍记到这一轮）', async () => {
  const { dataDir, env, attached } = handsEnv({ via: 'weixin' });
  writeFileSync(join(dataDir, 'workspace', 'r.txt'), 'x');
  const msg = await call([sendFileTool(env)], 'send_file', { path: 'r.txt' });
  expect(msg).toContain('微信发不了文件');
  expect(msg).toContain(join(dataDir, 'workspace', 'r.txt'));
  expect(attached).toHaveLength(1);
});

it('范围外和目录都不发', async () => {
  const { dataDir, env, attached } = handsEnv();
  mkdirSync(join(dataDir, 'workspace', 'd'));
  await expect(call([sendFileTool(env)], 'send_file', { path: join(dataDir, 'secrets', 'k') })).rejects.toThrow('先复制到工作目录再发');
  await expect(call([sendFileTool(env)], 'send_file', { path: 'd' })).rejects.toThrow('不是文件');
  expect(attached).toEqual([]);
});
