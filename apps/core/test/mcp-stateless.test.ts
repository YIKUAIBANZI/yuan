import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { dump } from 'js-yaml';
import { afterEach, expect, it, vi } from 'vitest';
import type { PermissionAsk } from '../src/agent/brain/types.ts';
import { startMcp, type McpHub } from '../src/agent/mcp.ts';
import type { ToolEnv } from '../src/agent/types.ts';

// 按 https://developers.google.com/workspace/guides/mcp-elicitation 的公开协议建替身，未录制真实账号流量。
const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'yuan', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
};
const STATE = '{"elicitationId":"opaque","requestBinding":"bound-to-original-args"}';
const networkFetch = globalThis.fetch;
type Rpc = { id: number; method: string; params: Record<string, unknown> };
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.unstubAllGlobals(); });

async function gmail(o: { sse?: boolean; ask?: boolean; allow?: boolean; choice?: string[]; repeat?: boolean; fail?: boolean; schema?: object; discoveryMeta?: boolean; routingHeaders?: boolean } = {}) {
  const seen: { method: string; version: string | undefined; rpc?: Rpc; route?: string; name?: string }[] = [];
  let executions = 0;
  const web = new Hono();
  web.all('/mcp/v1', async (ctx) => {
    const rpc = ctx.req.method === 'POST' ? await ctx.req.json<Rpc>() : undefined;
    seen.push({ method: ctx.req.method, version: ctx.req.header('mcp-protocol-version'), rpc,
      route: ctx.req.header('mcp-method'), name: ctx.req.header('mcp-name') });
    if (!rpc) return ctx.body(null, 405);
    const meta = rpc.params._meta as typeof META | undefined;
    // 真实公开 discovery（无凭据）先报 -32602；补 _meta 后还会因缺路由头报 -32020。
    if (o.discoveryMeta && rpc.method === 'server/discover' && (!meta?.['io.modelcontextprotocol/clientCapabilities'] || meta['io.modelcontextprotocol/protocolVersion'] !== '2026-07-28')) {
      return ctx.json({ jsonrpc: '2.0', id: rpc.id, error: { code: -32602, message: 'Missing or invalid io.modelcontextprotocol/protocolVersion or io.modelcontextprotocol/clientCapabilities in _meta' } }, 400);
    }
    if (o.routingHeaders && (ctx.req.header('mcp-method') !== rpc.method || (rpc.method === 'tools/call' && ctx.req.header('mcp-name') !== rpc.params.name))) {
      return ctx.json({ jsonrpc: '2.0', id: rpc.id, error: { code: -32020, message: 'Header mismatch' } }, 400);
    }
    expect(ctx.req.header('authorization')).toBe('Bearer fake-stateless-token');
    expect(ctx.req.header('accept')).toBe('application/json, text/event-stream');
    const reply = (result: object) => o.sse
      ? ctx.body(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result })}\n\n`, 200, { 'content-type': 'text/event-stream' })
      : ctx.json({ jsonrpc: '2.0', id: rpc.id, result });
    // 线上仍兼容旧 initialize；故意让旧实现也连上、列出工具，直到真正写入时才报同一 -32021。
    if (rpc.method === 'initialize') return reply({ protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'gmail', version: '1' } });
    if (rpc.method === 'notifications/initialized') return ctx.body(null, 202);
    if (rpc.method === 'server/discover') return reply({ _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'gmail', version: '1' } }, capabilities: { tools: {} } });
    if (rpc.method === 'tools/list') return reply({ tools: ['search_threads', 'trash_thread'].map((name) => ({ name, inputSchema: { type: 'object' } })) });
    if (rpc.method !== 'tools/call') return ctx.json({ jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Unknown method' } });
    if (rpc.params.name === 'search_threads') return reply({ resultType: 'complete', content: [{ type: 'text', text: 'test-thread' }] });
    if (!meta?.['io.modelcontextprotocol/clientCapabilities']?.elicitation?.form) return ctx.json({ jsonrpc: '2.0', id: rpc.id, error: {
      code: -32021, message: 'This action requires user confirmation, which this client does not support.', data: { requiredCapabilities: { elicitation: { form: {} } } },
    } }, 400);
    if (o.fail) return ctx.json({ jsonrpc: '2.0', id: rpc.id, error: { code: -32000, message: 'do not retry' } }, 500);
    if (!rpc.params.inputResponses || o.repeat) return reply({ resultType: 'input_required', requestState: STATE, inputRequests: {
      approval_choice: { method: 'elicitation/create', params: { mode: 'form', message: '**Move this thread to trash?**', requestedSchema: o.schema ?? {
        type: 'object', required: ['approval_choice'], properties: { approval_choice: { type: 'string',
          enum: o.choice ?? ['ALLOW_TOOL_ALWAYS', 'ALLOW_ONCE', 'DENY_ONCE'], enumNames: ['Always', 'Once', 'No'], default: 'ALLOW_TOOL_ALWAYS' } },
      } } },
    } });
    expect(rpc.params.requestState).toBe(STATE);
    expect(rpc.params.arguments).toEqual({ threadId: 'test-thread' });
    const answer = (rpc.params.inputResponses as Record<string, { action: string; content?: object }>).approval_choice;
    if (answer?.action !== 'accept') return reply({ resultType: 'complete', isError: true, content: [{ type: 'text', text: 'Action canceled' }] });
    expect(answer.content).toEqual({ approval_choice: 'ALLOW_ONCE' });
    executions++;
    return reply({ resultType: 'complete', content: [{ type: 'text', text: 'trashed test-thread' }] });
  });
  const srv = serve({ fetch: web.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((resolve) => srv.once('listening', resolve));
  cleanups.push(() => new Promise((resolve) => srv.close(resolve)));
  const local = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    // 只替换传输目标，走真实的目录地址选择和 SDK HTTP/SSE 解析；从不请求 Google。
    expect(url.origin).toBe('https://gmailmcp.googleapis.com');
    return networkFetch(`${local}${url.pathname}`, init);
  });
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-gmail-stateless-'));
  mkdirSync(join(dataDir, 'config'));
  writeFileSync(join(dataDir, 'config/mcp.yaml'), dump({ servers: { gmail: { url: 'https://gmailmcp.googleapis.com/mcp/v1', oauth: true, ask: o.ask ? ['trash_thread'] : [] } } }));
  const asks: PermissionAsk[] = []; const logs: object[] = [];
  const hub = await startMcp({ dataDir, env: {}, callbackUrl: () => 'http://localhost/oauth/callback', log: (e) => logs.push(e),
    secrets: { get: async () => JSON.stringify({ tokens: { access_token: 'fake-stateless-token', token_type: 'Bearer' } }), set: async () => {}, delete: async () => {} },
    approve: async (ask) => { asks.push(ask); return { allow: o.allow === true, reason: 'test' }; } });
  cleanups.push(() => hub.close());
  return { hub, seen, asks, logs, executions: () => executions };
}

const trash = (hub: McpHub) => hub.call('gmail', 'trash_thread', { threadId: 'test-thread' });
const callViaTool = async (hub: McpHub) => {
  const tools = hub.tools({ config: { agent: { name: '元' } }, turn: { turnId: 'test', threadId: 'test', via: 'web', signal: new AbortController().signal } } as ToolEnv);
  const tool = tools.find((t) => t.name === 'mcp__gmail__trash_thread');
  if (!tool) throw new Error('missing trash tool');
  return JSON.stringify(await tool.execute('test', { threadId: 'test-thread' } as never));
};

it.each([false, true])('Gmail 无状态确认（SSE=%s）：逐请求声明能力，原样续交，只允许本次', async (sse) => {
  const g = await gmail({ sse });
  expect(await g.hub.call('gmail', 'search_threads', {})).toMatchObject({ text: 'test-thread', isError: false });
  expect(await callViaTool(g.hub)).toContain('trashed test-thread');
  expect(g.executions()).toBe(1);
  expect(g.asks).toEqual([]);
  expect(g.logs).toContainEqual({ type: 'mcp_elicitation', server: 'gmail', action: 'accept' });
  expect(g.seen.map((s) => s.rpc?.method)).toEqual(['server/discover', 'tools/list', 'tools/call', 'tools/call', 'tools/call']);
  for (const request of g.seen) {
    expect(request.method).toBe('POST');
    expect(request.version).toBe('2026-07-28');
    if (request.rpc?.method !== 'server/discover') expect(request.rpc?.params._meta).toEqual(META);
  }
  const writes = g.seen.filter((s) => s.rpc?.params.name === 'trash_thread').map((s) => s.rpc?.params);
  expect(writes[0]).not.toHaveProperty('requestState');
  expect(writes[1]).toMatchObject({ name: 'trash_thread', arguments: { threadId: 'test-thread' }, requestState: STATE,
    inputResponses: { approval_choice: { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } } } });
});

it('Gmail 先问我的审批边界：拒绝不调用远端；批了才完成一次确认', async () => {
  const no = await gmail({ ask: true });
  expect(await callViaTool(no.hub)).toContain('没有执行 gmail.trash_thread');
  expect(no.asks).toHaveLength(1);
  expect(no.seen.filter((s) => s.rpc?.method === 'tools/call')).toEqual([]);
  const yes = await gmail({ ask: true, allow: true });
  expect(await callViaTool(yes.hub)).toContain('trashed test-thread');
  expect(yes.asks).toHaveLength(1);
  expect(yes.executions()).toBe(1);
});

it.each([
  { choice: ['ALLOW_TOOL_ALWAYS', 'DENY_ONCE'] },
  { schema: { type: 'object', required: ['reply'], properties: { reply: { type: 'string' } } } },
])('Gmail 表单无法只确认本次或需要主人写字：续交 decline，不能空成功', async (options) => {
  const g = await gmail(options);
  expect(await trash(g.hub)).toMatchObject({ isError: true, text: 'Action canceled' });
  expect(g.executions()).toBe(0);
  expect(g.seen.at(-1)?.rpc?.params.inputResponses).toEqual({ approval_choice: { action: 'decline' } });
});

it('Gmail 服务再次要确认：停止，不能循环重放写操作', async () => {
  const g = await gmail({ repeat: true });
  await expect(trash(g.hub)).rejects.toThrow('再次要求确认');
  expect(g.seen.filter((s) => s.rpc?.method === 'tools/call')).toHaveLength(2);
  expect(g.executions()).toBe(0);
});

it('Gmail HTTP 错误不自动重试写操作', async () => {
  const g = await gmail({ fail: true });
  await expect(trash(g.hub)).rejects.toThrow('do not retry');
  expect(g.seen.filter((s) => s.rpc?.method === 'tools/call')).toHaveLength(1);
});

it.each([
  { discoveryMeta: true, routingHeaders: false },
  { discoveryMeta: false, routingHeaders: true },
  { discoveryMeta: true, routingHeaders: true },
])('Gmail 启动发现与路由要求 %j：连接成功才向前台暴露工具', async (requirements) => {
  const g = await gmail(requirements);
  expect(g.hub.servers().map(({ state, why }) => ({ state, why }))).toEqual([{ state: 'on', why: undefined }]);
  expect(g.hub.catalog().map((t) => t.name)).toEqual(['search_threads', 'trash_thread']);
  expect(await callViaTool(g.hub)).toContain('trashed test-thread');
  expect(g.seen[0]?.rpc?.params._meta).toEqual(META);
  for (const request of g.seen) {
    expect(request.route).toBe(request.rpc?.method);
    expect(request.name).toBe(request.rpc?.method === 'tools/call' ? request.rpc.params.name : undefined);
  }
});
