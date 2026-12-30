// 进程内的假远端 MCP：要固定的 Authorization: Bearer <key>，不对回 401；key 也能放进地址的 ?key=。演「填了钥匙再连」那几家。
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';

export async function startFakeBearerMcp(key: string) {
  const seen: { auth: string | undefined; query: string }[] = [];
  const app = new Hono();
  app.all('/*', async (c) => {
    const auth = c.req.header('authorization');
    const query = new URL(c.req.url).searchParams.get('key') ?? '';
    seen.push({ auth, query });
    if (auth !== `Bearer ${key}` && query !== key) return c.body(null, 401);
    const server = new McpServer({ name: 'bearer', version: '1' });
    server.registerTool('whoami', { description: '我是谁', annotations: { readOnlyHint: true } }, () => ({ content: [{ type: 'text' as const, text: '主人' }] }));
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  });
  // 默认会换掉全局 Response，和 MCP 登录同进程时 SDK 就读不出登录报错。
  const http = await new Promise<ReturnType<typeof serve>>((resolve) => { const srv = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1', overrideGlobalObjects: false }, () => resolve(srv)); });
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  return {
    /** 对方的根地址；规格里的地址就用它。 */
    base, url: `${base}/mcp`, key, seen,
    /** 对方换了钥匙：旧的从下一个请求起回 401。 */
    rotate: (next: string) => { key = next; },
    close: () => new Promise<void>((resolve) => { (http as { closeAllConnections?: () => void }).closeAllConnections?.(); http.close(() => resolve()); }),
  };
}
export type FakeBearerMcp = Awaited<ReturnType<typeof startFakeBearerMcp>>;
