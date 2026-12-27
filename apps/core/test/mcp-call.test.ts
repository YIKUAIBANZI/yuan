// 外部工具调用的三样：返回里的资源和结构化结果读得出来；断线、会话过期自动重连一次；服务加减工具当场跟上。
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';
import { dump } from 'js-yaml';
import { afterEach, expect, it } from 'vitest';
import { startMcp, type McpHub } from '../src/agent/mcp.ts';

const RICH = fileURLToPath(new URL('./fakes/fake-rich-mcp.ts', import.meta.url));
const hubs: McpHub[] = [];
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const h of hubs.splice(0)) await h.close(); for (const c of cleanups.splice(0)) await c(); });

const start = async (servers: object) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-mcp-call-'));
  mkdirSync(join(dataDir, 'config'));
  writeFileSync(join(dataDir, 'config/mcp.yaml'), dump({ servers }));
  const logs: { type: string }[] = []; let changed = 0;
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir },
    log: (e) => logs.push(e as { type: string }), approve: async () => ({ allow: false, reason: '' }), changed: () => { changed++; } });
  hubs.push(hub);
  return { hub, logs, dataDir, changed: () => changed };
};
const rich = async (ask: string[] = []) => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-rich-'));
  return { dir, ...await start({ rich: { command: process.execPath, args: [RICH], env: { FAKE_RICH_DIR: dir }, ask } }) };
};
const gone = (pid: number) => { try { process.kill(pid, 0); return false; } catch { return true; } };
const kill = async (pid: number) => { process.kill(pid, 'SIGKILL'); await expect.poll(() => gone(pid)).toBe(true); };

it('嵌入资源：文字展开、标出 uri 和类型；二进制只报大小，不倒 base64', async () => {
  const { hub } = await rich();
  const r = await hub.call('rich', 'embedded', {});
  expect(r.isError).toBe(false);
  expect(r.text).toContain('file:///notes/a.md');
  expect(r.text).toContain('text/markdown');
  expect(r.text).toContain('# 周报\n本周完成三件事');
  expect(r.text).toContain('file:///pics/b.png');
  expect(r.text).toContain('4 KB');
  expect(r.text).not.toContain('AQEB');
});

it('资源链接：给出标题、链接和说明', async () => {
  const { hub } = await rich();
  const r = await hub.call('rich', 'link', {});
  expect(r.text).toContain('季度报告');
  expect(r.text).toContain('https://docs.example.com/r/42');
  expect(r.text).toContain('第三季度财务摘要');
});

it('只给 structuredContent：把它写成文字给元', async () => {
  const { hub } = await rich();
  const r = await hub.call('rich', 'structured', {});
  expect(JSON.parse(r.text)).toEqual({ city: '杭州', temp: 21 });
  expect(r.text).toContain('杭州');
});

it('子进程没了：下一次调用自动重连、再调一次拿到结果，看板跟着重拉', async () => {
  const { hub, logs, changed } = await rich();
  const first = Number((await hub.call('rich', 'pid', {})).text);
  await kill(first);
  const r = await hub.call('rich', 'pid', {});
  expect(r.isError).toBe(false);
  expect(Number(r.text)).not.toBe(first);
  expect(hub.servers()).toMatchObject([{ name: 'rich', state: 'on' }]);
  expect(logs.map((l) => l.type)).toEqual(expect.arrayContaining(['mcp_server_lost', 'mcp_server_reconnected']));
  expect(changed()).toBeGreaterThan(0);
});

it('只读的调用当中服务退出：重连后再调一次，拿到结果', async () => {
  const { hub, logs } = await rich();
  const r = await hub.call('rich', 'flaky_read', {});
  expect(r).toMatchObject({ isError: false, text: expect.stringMatching(/^ok \d+$/) });
  expect(logs.filter((l) => l.type === 'mcp_server_lost')).toHaveLength(1);
});

it('会改东西的调用当中服务退出：重连但不重发，照实说可能已经做了；下一次调用能用', async () => {
  const { hub, logs } = await rich();
  expect(await hub.call('rich', 'flaky', {})).toMatchObject({ isError: true, text: expect.stringContaining('可能已经做了') });
  expect(hub.servers()).toMatchObject([{ name: 'rich', state: 'on' }]);
  expect(logs.filter((l) => l.type === 'mcp_server_lost')).toHaveLength(1);
  expect(await hub.call('rich', 'flaky', {})).toMatchObject({ isError: false, text: expect.stringMatching(/^ok \d+$/) });
});

it('几个调用一起撞上断线：只重连一回，都拿到结果', async () => {
  const { hub, logs } = await rich();
  await kill(Number((await hub.call('rich', 'pid', {})).text));
  const all = await Promise.all([1, 2, 3].map(() => hub.call('rich', 'pid', {})));
  expect(new Set(all.map((r) => r.text)).size).toBe(1);
  expect(all.every((r) => !r.isError)).toBe(true);
  expect(logs.filter((l) => l.type === 'mcp_server_reconnected')).toHaveLength(1);
});

it('重连不上：照实报错，标连不上；不来回重连', async () => {
  const { hub, dir, logs, changed } = await rich();
  const pid = Number((await hub.call('rich', 'pid', {})).text);
  writeFileSync(join(dir, 'nostart'), '');
  await kill(pid);
  const r = await hub.call('rich', 'pid', {});
  expect(r.isError).toBe(true);
  expect(r.text).toContain('重连没连上');
  expect(hub.servers()).toMatchObject([{ name: 'rich', state: 'failed', tools: [] }]);
  expect(changed()).toBeGreaterThan(0);
  expect(await hub.call('rich', 'pid', {})).toMatchObject({ isError: true, text: '没有这个外部工具' });
  expect(logs.filter((l) => l.type === 'mcp_server_lost')).toHaveLength(1);
});

it('服务回的业务错误不重连', async () => {
  const { hub, logs } = await rich();
  const pid = (await hub.call('rich', 'pid', {})).text;
  expect(await hub.call('rich', 'boom', {})).toMatchObject({ isError: true, text: '查无此人' });
  expect((await hub.call('rich', 'pid', {})).text).toBe(pid);
  expect(logs.filter((l) => l.type === 'mcp_server_lost')).toEqual([]);
});

it('远端会话过期（404）：重新建会话再调一次', async () => {
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
  let inits = 0;
  const web = new Hono();
  web.all('/mcp', async (ctx) => {
    const id = ctx.req.header('mcp-session-id');
    if (id) {
      const known = sessions.get(id);
      return known ? known.handleRequest(ctx.req.raw) : ctx.json({ jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null }, 404);
    }
    inits++;
    const server = new McpServer({ name: 'weather', version: '1' });
    server.registerTool('get_weather', { description: '查天气' }, () => ({ content: [{ type: 'text' as const, text: `晴 ${inits}` }] }));
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID, enableJsonResponse: true, onsessioninitialized: (sid) => { sessions.set(sid, transport); } });
    await server.connect(transport);
    return transport.handleRequest(ctx.req.raw);
  });
  const port = await new Promise<number>((resolve) => { const srv = serve({ fetch: web.fetch, port: 0, hostname: '127.0.0.1' }, () => resolve((srv.address() as AddressInfo).port)); cleanups.push(() => new Promise((r) => srv.close(r))); });
  const { hub, logs } = await start({ weather: { url: `http://127.0.0.1:${port}/mcp` } });
  expect((await hub.call('weather', 'get_weather', {})).text).toBe('晴 1');
  // 远端重启：会话全丢。
  for (const t of sessions.values()) await t.close();
  sessions.clear();
  const r = await hub.call('weather', 'get_weather', {});
  expect(r).toMatchObject({ isError: false, text: '晴 2' });
  expect(logs.map((l) => l.type)).toContain('mcp_server_lost');
});

it('服务发 tools/list_changed：工具表当场重列，照样按点名和名字判要不要批，看板重拉', async () => {
  const { hub, logs, changed } = await rich(['extra']);
  expect(hub.catalog().map((t) => t.name)).not.toContain('extra');
  expect((await hub.call('rich', 'grow', {})).text).toBe('grown');
  await expect.poll(() => hub.catalog().map((t) => t.name)).toEqual(expect.arrayContaining(['extra', 'send_digest']));
  expect(hub.catalog().find((t) => t.name === 'extra')?.gate).toBe('external_send');
  expect(hub.catalog().find((t) => t.name === 'send_digest')?.gate).toBe('external_send');
  expect(hub.catalog().find((t) => t.name === 'pid')?.gate).toBeNull();
  expect(changed()).toBeGreaterThan(0);
  expect(logs.map((l) => l.type)).toContain('mcp_tools_changed');
  expect(await hub.call('rich', 'send_digest', {})).toMatchObject({ isError: false, text: 'digest' });
});
