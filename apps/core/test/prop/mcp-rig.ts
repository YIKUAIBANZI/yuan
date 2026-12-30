// 进程内的假远端 MCP 服务：换掉全局 fetch，不开端口，每个回合只走微任务，假时钟和大量用例都跑得快。
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dump } from 'js-yaml';
import { vi } from 'vitest';
import { startMcp, type McpHub } from '../../src/agent/mcp.ts';
import type { Approver, PermissionAsk } from '../../src/agent/brain/types.ts';
import type { ToolEnv } from '../../src/agent/types.ts';
import type { CatalogEntry } from '../../src/agent/mcp-catalog.ts';

export type Rpc = { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown>; [k: string]: unknown } };
export type Service = {
  tools: { name: string; readOnly?: boolean }[];
  /** 回工具结果；回 Response 就原样发出去。 */
  call: (rpc: Rpc) => object | Response | Promise<object | Response>;
  /** 每个 RPC 进门先过它：回 Response 就不往下走，抛错就是网络错。 */
  before?: (rpc: Rpc) => Response | undefined | Promise<Response | undefined>;
  seen: { rpc: Rpc; headers: Headers }[];
};
export const service = (over: Partial<Service> = {}): Service => ({ tools: [{ name: 'echo', readOnly: true }], call: () => ({ content: [{ type: 'text', text: 'ok' }] }), seen: [], ...over });

export function stubServices(hosts: Record<string, Service>) {
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const svc = hosts[url.host];
    if (!svc) throw new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
    if ((init?.method ?? 'GET') !== 'POST') return new Response(null, { status: 405 });
    const rpc = JSON.parse(init?.body as string) as Rpc;
    svc.seen.push({ rpc, headers: new Headers(init?.headers) });
    const early = await svc.before?.(rpc);
    if (early) return early;
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    const result = rpc.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } }
      : rpc.method === 'tools/list' ? { tools: svc.tools.map((t) => ({ name: t.name, inputSchema: { type: 'object' }, ...(t.readOnly && { annotations: { readOnlyHint: true } }) })) }
      : rpc.method === 'tools/call' ? await svc.call(rpc) : {};
    return result instanceof Response ? result : Response.json({ jsonrpc: '2.0', id: rpc.id, result });
  });
}

export async function rig(servers: Record<string, object>, o: { approve?: Approver; dataDir?: string; catalog?: CatalogEntry[]; secrets?: Record<string, string> } = {}) {
  const dataDir = o.dataDir ?? mkdtempSync(join(tmpdir(), 'yuan-mcp-prop-'));
  if (!o.dataDir) { mkdirSync(join(dataDir, 'config')); writeFileSync(join(dataDir, 'config/mcp.yaml'), dump({ servers })); }
  const logs: { type: string; reason?: string; raw?: string }[] = []; const asks: PermissionAsk[] = [];
  const secrets = new Map(Object.entries(o.secrets ?? {}));
  const hub: McpHub = await startMcp({ dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, callbackUrl: () => 'http://localhost/oauth/callback',
    log: (e) => logs.push(e as { type: string }), catalog: o.catalog ?? [], secrets: { get: async (a) => secrets.get(a), set: async (a, t) => { secrets.set(a, t); }, delete: async (a) => { secrets.delete(a); } },
    approve: async (ask, signal) => { asks.push(ask); return o.approve ? o.approve(ask, signal) : { allow: false, reason: '主人拒绝了。' }; } });
  return { hub, dataDir, logs, asks, file: () => readFileSync(join(dataDir, 'config/mcp.yaml'), 'utf8') };
}

export const env = (ownerAsked?: (s: string) => boolean) => ({ config: { agent: { name: '元' } }, turn: { who: { of: 'main', name: '主对话' }, turnId: 'turn-1', threadId: 'th', via: 'web', signal: new AbortController().signal }, ...(ownerAsked && { ownerAsked }) }) as unknown as ToolEnv;

export async function run(hub: McpHub, name: string, args: object, e = env()): Promise<string> {
  const tool = hub.tools(e).find((t) => t.name === name);
  if (!tool) throw new Error(`没有工具 ${name}`);
  return ((await tool.execute('1', args as never)) as { content: { text: string }[] }).content[0]?.text ?? '';
}
