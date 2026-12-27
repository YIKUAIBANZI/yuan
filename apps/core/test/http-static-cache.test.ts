import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createHttpApp, StreamHub } from '../src/http/server.ts';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { boardClient, testConfig } from './helpers.ts';

async function rig() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-static-cache-'));
  const config = testConfig(dataDir, 'http://127.0.0.1:1'); config.models.router = null;
  const ledger = new Ledger(dataDir); const writer = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'UTC' });
  const yuan = new Yuan({ dataDir, config, ledger, writer, env: {}, emit: () => {} });
  const distDir = join(dataDir, 'dist');
  mkdirSync(join(distDir, 'assets'), { recursive: true });
  writeFileSync(join(distDir, 'index.html'), '<h1>前端</h1>');
  writeFileSync(join(distDir, 'assets', 'app-abc123.js'), 'window.x = 1;');
  writeFileSync(join(distDir, 'favicon.svg'), '<svg/>');
  const app = createHttpApp({ dataDir, config, ledger, writer, yuan, hub: new StreamHub(), port: () => config.http.port, distDir,
    mount: (a) => { a.get('/api/boom', () => { throw new Error('数据库炸了'); }); } });
  const get = await boardClient(dataDir, config.http.port, (url, init) => app.request(url, init));
  const done = async () => { await yuan.close(); ledger.close(); rmSync(dataDir, { recursive: true, force: true }); };
  return { dataDir, get, done };
}

it('assets 下带哈希的文件一直缓存；入口页和深层路径的回退页每次都要问；其它文件不加缓存头', async () => {
  const r = await rig();
  try {
    expect((await r.get('/assets/app-abc123.js')).headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
    expect((await r.get('/')).headers.get('cache-control')).toBe('no-cache');
    const spa = await r.get('/deep/spa/path');
    expect(await spa.text()).toBe('<h1>前端</h1>');
    expect(spa.headers.get('cache-control')).toBe('no-cache');
    expect((await r.get('/favicon.svg')).headers.get('cache-control')).toBeNull();
  } finally { await r.done(); }
});

it('接口处理时抛错：回给看板一句说得清的话，日志多一行 http_failed 带方法、路径、原因', async () => {
  const r = await rig();
  try {
    const res = await r.get('/api/boom');
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: '出错了，原因在日志里' });
    const files = readdirSync(join(r.dataDir, 'logs')).filter((n) => /^core-.*\.log$/.test(n));
    const lines = files.flatMap((n) => readFileSync(join(r.dataDir, 'logs', n), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>));
    expect(lines.filter((l) => l.type === 'http_failed')).toEqual([expect.objectContaining({ type: 'http_failed', method: 'GET', path: '/api/boom', message: '数据库炸了' })]);
  } finally { await r.done(); }
});
