import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createHttpApp, StreamHub } from '../src/http/server.ts';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { boardClient, present, testConfig, waitFor } from './helpers.ts';
it('临时 dist：缺失中文说明、静态资源 MIME、SPA 回退、编码穿越及符号链接越界拒绝', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-static-'));
  const config = testConfig(dataDir, 'http://127.0.0.1:1'); config.models.router = null;
  const ledger = new Ledger(dataDir); const writer = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'UTC' });
  const router = new Yuan({ dataDir, config, ledger, writer, env: {}, emit: () => {} });
  const distDir = join(dataDir, 'dist');
  const app = createHttpApp({ dataDir, config, ledger, writer, yuan: router, hub: new StreamHub(), port: () => config.http.port, distDir });
  const get = await boardClient(dataDir, config.http.port, (url, init) => app.request(url, init));
  try {
    expect(await (await get('/')).text()).toContain('前端尚未构建');
    mkdirSync(distDir); writeFileSync(join(distDir, 'index.html'), '<h1>临时前端</h1>');
    writeFileSync(join(distDir, 'main.js'), 'window.test = true;');
    writeFileSync(join(dataDir, 'private.txt'), '不能泄漏'); symlinkSync(join(dataDir, 'private.txt'), join(distDir, 'leak'));
    expect(await (await get('/deep/spa/path')).text()).toBe('<h1>临时前端</h1>');
    const js = await get('/main.js'); expect(js.headers.get('content-type')).toContain('javascript');
    expect(await js.text()).toBe('window.test = true;');
    expect((await get('/leak')).status).toBe(403);
    expect((await get('/%2e%2e%2fprivate.txt')).status).toBe(403);
    expect((await get('/api/unknown')).status).toBe(404);
  } finally { await router.close(); ledger.close(); rmSync(dataDir, { recursive: true, force: true }); }
});

it('SSE 每 15 秒发送心跳事件，取消读取后清除订阅与定时器', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-heartbeat-'));
  const config = testConfig(dataDir, 'http://127.0.0.1:1'); config.models.router = null;
  const ledger = new Ledger(dataDir); const writer = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'UTC' });
  const router = new Yuan({ dataDir, config, ledger, writer, env: {}, emit: () => {} });
  const hub = new StreamHub(); const app = createHttpApp({ dataDir, config, ledger, writer, yuan: router, hub, port: () => config.http.port });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    const client = await boardClient(dataDir, config.http.port, (url, init) => app.request(url, init));
    const response = await client('/api/stream');
    const reader = present(response.body).getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(': connected\n\n');
    expect(hub.disconnects.size).toBe(1);
    await vi.advanceTimersByTimeAsync(15000);
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('event: heartbeat\ndata: {}\n\n');
    await reader.cancel(); await waitFor(() => hub.disconnects.size === 0);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); hub.close(); await router.close(); ledger.close(); rmSync(dataDir, { recursive: true, force: true }); }
});

it('视频按 Range 只回那一段：整文件、一段、bytes=0-、越界 416；mp4/webp 带对的类型；HEAD 和空文件', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-range-'));
  const config = testConfig(dataDir, 'http://127.0.0.1:1'); config.models.router = null;
  const ledger = new Ledger(dataDir); const writer = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'UTC' });
  const router = new Yuan({ dataDir, config, ledger, writer, env: {}, emit: () => {} });
  const distDir = join(dataDir, 'dist');
  const app = createHttpApp({ dataDir, config, ledger, writer, yuan: router, hub: new StreamHub(), port: () => config.http.port, distDir });
  const get = await boardClient(dataDir, config.http.port, (url, init) => app.request(url, init));
  const ranged = (range: string) => get('/assets/clip.mp4', { headers: { Range: range } });
  try {
    mkdirSync(join(distDir, 'assets'), { recursive: true }); writeFileSync(join(distDir, 'index.html'), '<h1>入口</h1>');
    const bytes = Buffer.from('0123456789');
    writeFileSync(join(distDir, 'assets', 'clip.mp4'), bytes); writeFileSync(join(distDir, 'assets', 'still.webp'), 'w');

    const whole = await get('/assets/clip.mp4');
    expect(whole.status).toBe(200); expect(whole.headers.get('content-type')).toBe('video/mp4');
    expect(whole.headers.get('accept-ranges')).toBe('bytes'); expect(await whole.text()).toBe('0123456789');
    expect((await get('/assets/still.webp')).headers.get('content-type')).toBe('image/webp');

    const part = await ranged('bytes=2-5');
    expect(part.status).toBe(206); expect(part.headers.get('content-range')).toBe('bytes 2-5/10');
    expect(part.headers.get('content-length')).toBe('4'); expect(part.headers.get('content-type')).toBe('video/mp4');
    expect(await part.text()).toBe('2345');

    const rest = await ranged('bytes=0-');
    expect(rest.status).toBe(206); expect(rest.headers.get('content-range')).toBe('bytes 0-9/10'); expect(await rest.text()).toBe('0123456789');
    const head = await get('/assets/clip.mp4', { method: 'HEAD' });
    expect([head.status, head.headers.get('content-length'), head.body]).toEqual([200, '10', null]);
    writeFileSync(join(distDir, 'assets', 'empty.mp4'), '');
    const empty = await get('/assets/empty.mp4');
    expect([empty.status, empty.headers.get('content-length'), await empty.text()]).toEqual([200, '0', '']);

    // Safari 先探两个字节。
    expect(await (await ranged('bytes=0-1')).text()).toBe('01');
    expect(await (await ranged('bytes=8-99')).text()).toBe('89');

    for (const bad of ['bytes=10-', 'bytes=5-2', 'bytes=0-1,4-5', 'items=0-1']) {
      const refused = await ranged(bad);
      expect(refused.status, bad).toBe(416); expect(refused.headers.get('content-range')).toBe('bytes */10');
    }
  } finally { await router.close(); ledger.close(); rmSync(dataDir, { recursive: true, force: true }); }
});
