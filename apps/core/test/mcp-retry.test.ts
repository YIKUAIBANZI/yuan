// 启动时没连上的服务过一会儿自己再连。
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';
import { dump } from 'js-yaml';
import { afterEach, expect, it, vi } from 'vitest';
import { startMcp } from '../src/agent/mcp.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); vi.useRealTimers(); });

/** 一台远端服务：status 给了就只回这个状态码，null 就掐断连接，undefined 正常。 */
async function setup(status: number | null | undefined) {
  const remote = { status, hits: 0 };
  const web = new Hono(); web.all('/mcp', async (ctx) => {
    remote.hits++;
    if (remote.status === null) { (ctx.env as { incoming: { socket: { destroy: () => void } } }).incoming.socket.destroy(); return new Response(null); }
    if (remote.status) return new Response('no', { status: remote.status });
    const server = new McpServer({ name: 'weather', version: '1' });
    server.registerTool('get_weather', { description: '查天气' }, () => ({ content: [{ type: 'text' as const, text: '晴' }] }));
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport); return transport.handleRequest(ctx.req.raw);
  });
  const port = await new Promise<number>((resolve) => { const srv = serve({ fetch: web.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve((srv.address() as AddressInfo).port)); cleanups.push(() => srv.close()); });
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-mcp-retry-')); mkdirSync(join(dataDir, 'config'));
  writeFileSync(join(dataDir, 'config/mcp.yaml'), dump({ servers: { weather: { url: `http://127.0.0.1:${port}/mcp` } } }));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const logs: { type: string; reason?: string }[] = []; const changed = vi.fn();
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/cb', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: (e) => logs.push(e as { type: string }), changed, approve: async () => ({ allow: false, reason: '' }) });
  cleanups.push(() => hub.close());
  await hub.ready;
  return { hub, remote, logs, changed, state: () => hub.servers()[0]?.state };
}

it('网络断着没连上：日志写真原因，一分钟后自己再试，通了就能用并叫看板重拉', async () => {
  const f = await setup(null);
  expect(f.state()).toBe('failed');
  expect(f.hub.servers()[0]?.why).toBeTruthy();
  expect(f.logs.find((l) => l.type === 'mcp_server_failed')?.reason).toMatch(/fetch failed（.+）/);
  const hits = f.remote.hits; await vi.advanceTimersByTimeAsync(59_000); expect(f.remote.hits).toBe(hits);
  await vi.advanceTimersByTimeAsync(1000);
  await vi.waitFor(() => expect(f.logs.filter((l) => l.type === 'mcp_server_failed')).toHaveLength(2));
  f.remote.status = undefined; const again = f.remote.hits;
  await vi.advanceTimersByTimeAsync(4 * 60_000); expect(f.remote.hits).toBe(again);
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(f.state()).toBe('on'));
  expect(f.hub.servers()[0]?.why).toBeUndefined();
  await vi.waitFor(() => expect(f.changed).toHaveBeenCalled());
  expect(f.logs.at(-1)?.type).toBe('mcp_server_reconnected');
});

it('钥匙不对不自己重试；主人断开的不再连', async () => {
  const denied = await setup(403); expect(denied.state()).toBe('failed');
  const hits = denied.remote.hits; await vi.advanceTimersByTimeAsync(60 * 60_000); expect(denied.remote.hits).toBe(hits);
  const off = await setup(null); await off.hub.disconnect('weather');
  const before = off.remote.hits; await vi.advanceTimersByTimeAsync(60 * 60_000); expect(off.remote.hits).toBe(before); expect(off.state()).toBe('off');
});
