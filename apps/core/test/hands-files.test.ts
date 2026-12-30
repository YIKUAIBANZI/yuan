import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReadTool, createWriteTool } from '@earendil-works/pi-coding-agent';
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

it('读图片拿到的是图，不是一堆乱码；大图压到 1 MB 以内', async () => {
  const read = async (path: string) => {
    const r = await tools.find((t) => t.name === 'read_file')?.execute('x', { path }) as { content: { type: string; text?: string; data?: string; mimeType?: string }[] };
    return { types: r.content.map((c) => c.type), text: r.content[0]?.text, image: r.content[1] };
  };
  // 1×1 的 PNG，扩展名故意写错：按文件头认。
  writeFileSync(join(ws, 'dot.txt'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  const dot = await read('dot.txt');
  expect(dot.types).toEqual(['text', 'image']); expect(dot.image?.mimeType).toBe('image/png');
  expect(dot.text).not.toContain('IHDR');
  // 没压缩过的噪点图，约 4.3 MB。
  const w = 1200; const bmp = Buffer.alloc(54 + w * w * 3); bmp.write('BM'); bmp.writeUInt32LE(bmp.length, 2); bmp.writeUInt32LE(54, 10); bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(w, 18); bmp.writeInt32LE(w, 22); bmp.writeUInt16LE(1, 26); bmp.writeUInt16LE(24, 28);
  for (let i = 54; i < bmp.length; i++) bmp[i] = (i * 7919) % 251;
  writeFileSync(join(ws, 'big.bmp'), bmp);
  const big = (await read('big.bmp')).image?.data?.length;
  expect(big).toBeGreaterThan(0); expect(big).toBeLessThanOrEqual(1024 * 1024);
});

it('给模型看的 read_file、write_file 和 pi 的 read、write 一字不差', () => {
  const shown = (t: { label: string; description: string; parameters: unknown; constrainedSampling?: unknown }) =>
    JSON.stringify([t.label, t.description.replace(/ 给主人看的.*$/, ''), t.parameters, t.constrainedSampling]);
  expect(tools.map(shown)).toEqual([createReadTool(ws), createWriteTool(ws)].map(shown));
});
