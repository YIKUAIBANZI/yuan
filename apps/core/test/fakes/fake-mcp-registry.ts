// 假的 MCP 官方登记处：照 https://registry.modelcontextprotocol.io/v0.1/servers 的回包形状答，名单由测试放。
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';

export type RegistryRow = { name: string; title?: string; description?: string; url?: string; requiredHeader?: string; status?: 'active' | 'deprecated' | 'deleted' };

export async function startFakeMcpRegistry(rows: RegistryRow[] = []) {
  const state = { rows, /** 开着就一直回 503。 */ down: false };
  /** 每次来搜的词，按先后。 */
  const queries: string[] = [];
  const app = new Hono();
  app.get('/v0.1/servers', (c) => {
    if (state.down) return c.text('unavailable', 503);
    const q = c.req.query('search') ?? '';
    queries.push(q);
    const hits = state.rows.filter((r) => r.name.toLowerCase().includes(q.toLowerCase()));
    return c.json({ servers: hits.map((r) => ({
      server: { name: r.name, version: '1.0.0', description: r.description ?? '', ...(r.title && { title: r.title }),
        ...(r.url && { remotes: [{ type: 'streamable-http', url: r.url, ...(r.requiredHeader && { headers: [{ name: r.requiredHeader, isRequired: true, isSecret: true }] }) }] }) },
      _meta: { 'io.modelcontextprotocol.registry/official': { status: r.status ?? 'active', isLatest: true } },
    })), metadata: { count: hits.length } });
  });
  // 默认会换掉全局 Response，和 MCP 登录同进程时 SDK 就读不出登录报错。
  const http = await new Promise<ReturnType<typeof serve>>((resolve) => { const srv = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1', overrideGlobalObjects: false }, () => resolve(srv)); });
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, queries, state,
    close: () => new Promise<void>((resolve) => { (http as { closeAllConnections?: () => void }).closeAllConnections?.(); http.close(() => resolve()); }),
  };
}
export type FakeMcpRegistry = Awaited<ReturnType<typeof startFakeMcpRegistry>>;
