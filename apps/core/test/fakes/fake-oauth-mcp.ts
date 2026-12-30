// 进程内的假「授权服务器 + 远端 MCP 服务」，两档：默认档演 MCP 授权规范里的 OAuth 2.1（PKCE S256）、RFC 9728 受保护资源元数据、RFC 8414 服务器元数据和 RFC 7591 动态注册；自备客户端档（/own/...）没有注册端点，只认预设的 client_id，连接和列工具不要凭据，调工具才回 401。
import { createHash, randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { z } from 'zod';

export type OauthMode = 'approve' | 'deny' | 'hold';
type Code = { challenge: string; redirectUri: string; clientId: string; email?: string };
/** 给某一家换一套工具：名字、标题、说明、只读。走查用，不给就是下面那两个。 */
export type FakeTool = [name: string, title: string, description: string, readOnly?: true];

export async function startFakeOauthMcp(tools: Record<string, FakeTool[]> = {}) {
  const state = { mode: 'approve' as OauthMode };
  const access = new Set<string>();
  const refresh = new Set<string>();
  const codes = new Map<string, Code>();
  const registrations: Record<string, unknown>[] = [];
  const issued: string[] = [];
  /** 自备客户端档认的那一个客户端。 */
  const own = {
    clientId: 'byo-client', secret: undefined as string | undefined,
    /** 每家受保护资源元数据里的 scopes_supported；不给就不写这个字段。 */
    scopes: {} as Record<string, string[]>,
    /** 自备档令牌响应里的 scope；不给就不带这个字段（等于全给）。 */
    tokenScope: undefined as string | undefined,
    /** 除了 clientId 还认的客户端：密钥，和建它的账号（个人模式：别的账号来授权停在报错页）。 */
    clients: new Map<string, { secret: string; user: string }>(),
    /** 主人在授权页上选的那个账号；不给的话问邮箱回 403。 */
    email: undefined as string | undefined,
    /** 这几家的 MCP 端点回 500。 */
    down: new Set<string>(),
    /** 每次调工具带来的令牌是哪个邮箱的。 */
    called: [] as { id: string; tool: string; email: string | undefined }[],
    /** MCP 端点收到过的所有令牌。 */
    bearers: [] as string[],
  };
  const ownAuthorizes: Record<string, string>[] = [];
  let refreshes = 0;
  let requests = 0;
  let base = '';
  const token = (prefix: string) => `${prefix}-${randomBytes(18).toString('base64url')}`;
  const emails = new Map<string, string | undefined>();
  /** 令牌是哪个客户端换的，续期也只认它。 */
  const holders = new Map<string, string>();
  const mint = (scope?: string, email?: string) => {
    const a = token('at'); const r = token('rt');
    emails.set(a, email); emails.set(r, email);
    access.add(a); refresh.add(r); issued.push(a, r);
    return { access_token: a, token_type: 'Bearer', expires_in: 3600, refresh_token: r, ...(scope !== undefined && { scope }) };
  };

  /** token 开着：令牌接口回 502 加一页网页。 */
  const broken = { token: false };
  const app = new Hono();
  app.use('*', async (c, next) => { requests++; await next(); });
  const stalls = new Map<'token' | 'discovery', { hit: () => void; gate: Promise<void> }>();
  app.use('*', async (c, next) => {
    const held = stalls.get(c.req.path.startsWith('/.well-known/') ? 'discovery' : 'token');
    if (held && (c.req.path.startsWith('/.well-known/') || c.req.path.endsWith('/token'))) { held.hit(); await held.gate; }
    await next();
  });
  app.get('/.well-known/oauth-protected-resource/:id/mcp', (c) => c.json({ resource: `${base}/${c.req.param('id')}/mcp`, authorization_servers: [base], bearer_methods_supported: ['header'] }));
  app.get('/.well-known/oauth-authorization-server', (c) => c.json({
    issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`,
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
  }));
  app.get('/.well-known/oauth-protected-resource/own/:id/mcp', (c) => c.json({ resource: `${base}/own/${c.req.param('id')}/mcp`, authorization_servers: [`${base}/own`], bearer_methods_supported: ['header'],
    ...(own.scopes[c.req.param('id')] && { scopes_supported: own.scopes[c.req.param('id')] }) }));
  app.get('/.well-known/oauth-authorization-server/own', (c) => c.json({
    issuer: `${base}/own`, authorization_endpoint: `${base}/own/authorize`, token_endpoint: `${base}/own/token`,
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['client_secret_post', 'none'],
  }));
  app.post('/register', async (c) => {
    const meta = await c.req.json() as Record<string, unknown>;
    registrations.push(meta);
    return c.json({ ...meta, client_id: `client-${registrations.length}`, client_id_issued_at: Math.floor(Date.now() / 1000) }, 201);
  });

  const back = (q: URLSearchParams, extra: Record<string, string>) => {
    const to = new URL(q.get('redirect_uri') as string);
    for (const [k, v] of Object.entries(extra)) to.searchParams.set(k, v);
    if (q.get('state')) to.searchParams.set('state', q.get('state') as string);
    return to.href;
  };
  const grant = (q: URLSearchParams) => {
    const code = token('code');
    codes.set(code, { challenge: q.get('code_challenge') ?? '', redirectUri: q.get('redirect_uri') ?? '', clientId: q.get('client_id') ?? '', ...(own.email && { email: own.email }) });
    return back(q, { code });
  };
  const authorizePage = (c: Context) => {
    const q = new URL(c.req.url).searchParams;
    if (state.mode === 'deny') return c.redirect(back(q, { error: 'access_denied' }));
    if (state.mode === 'approve') return c.redirect(grant(q));
    return c.html(`<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>授权</title></head><body><a href="/authorize/grant?${q.toString().replaceAll('&', '&amp;')}">授权</a> <a href="${back(q, { error: 'access_denied' }).replaceAll('&', '&amp;')}">拒绝</a></body></html>`);
  };
  app.get('/authorize', authorizePage);
  app.get('/own/authorize', (c) => {
    const q = new URL(c.req.url).searchParams;
    ownAuthorizes.push(Object.fromEntries(q));
    const extra = own.clients.get(q.get('client_id') ?? '');
    if (q.get('client_id') !== own.clientId && !extra) return c.text('unauthorized_client', 400);
    if (extra && extra.user !== own.email) return c.text('client_user_mismatch', 400);
    return authorizePage(c);
  });
  app.get('/authorize/grant', (c) => c.redirect(grant(new URL(c.req.url).searchParams)));

  const invalid = (c: { json: (b: object, s: 400) => Response }) => c.json({ error: 'invalid_grant' }, 400);
  app.post('/token', async (c) => {
    if (broken.token) return c.html('<html><body>nginx-broke</body></html>', 502);
    const form = new URLSearchParams(await c.req.text());
    if (form.get('grant_type') === 'authorization_code') {
      const code = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!code || code.challenge !== challenge || code.redirectUri !== form.get('redirect_uri')) return invalid(c);
      return c.json(mint());
    }
    if (form.get('grant_type') === 'refresh_token') {
      if (!refresh.has(form.get('refresh_token') ?? '')) return invalid(c);
      refreshes++;
      return c.json({ ...mint(), refresh_token: form.get('refresh_token') });
    }
    return c.json({ error: 'unsupported_grant_type' }, 400);
  });

  app.post('/own/token', async (c) => {
    const form = new URLSearchParams(await c.req.text());
    const client = form.get('client_id') ?? '';
    const secret = client === own.clientId ? own.secret : own.clients.get(client)?.secret;
    if ((client !== own.clientId && !own.clients.has(client)) || (secret !== undefined && form.get('client_secret') !== secret)) return c.json({ error: 'invalid_client' }, 401);
    if (form.get('grant_type') === 'authorization_code') {
      const code = codes.get(form.get('code') ?? '');
      codes.delete(form.get('code') ?? '');
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
      if (!code || code.clientId !== client || code.challenge !== challenge || code.redirectUri !== form.get('redirect_uri')) return invalid(c);
      const minted = mint(own.tokenScope, code.email);
      holders.set(minted.refresh_token, client);
      return c.json(minted);
    }
    if (form.get('grant_type') === 'refresh_token') {
      if (!refresh.has(form.get('refresh_token') ?? '') || holders.get(form.get('refresh_token') ?? '') !== client) return invalid(c);
      refreshes++;
      return c.json({ ...mint(undefined, emails.get(form.get('refresh_token') ?? '')), refresh_token: form.get('refresh_token') });
    }
    return c.json({ error: 'unsupported_grant_type' }, 400);
  });

  app.get('/own/profile', (c) => {
    const bearer = c.req.header('authorization')?.replace(/^Bearer /, '') ?? '';
    if (!access.has(bearer)) return c.json({ error: 'unauthorized' }, 401);
    const email = emails.get(bearer);
    return email ? c.json({ emailAddress: email }) : c.json({ error: 'forbidden' }, 403);
  });

  const serve1 = async (c: { req: { raw: Request } }, id: string) => {
    const server = new McpServer({ name: id, version: '1' });
    for (const [name, title, description, readOnly] of tools[id] ?? []) {
      server.registerTool(name, { title, description, ...(readOnly && { annotations: { readOnlyHint: true } }) }, () => ({ content: [{ type: 'text' as const, text: name }] }));
    }
    if (!tools[id]) server.registerTool('search', { description: '搜索', inputSchema: { query: z.string() }, annotations: { readOnlyHint: true } },
      ({ query }) => ({ content: [{ type: 'text' as const, text: `找到 3 条：${query}` }] }));
    if (!tools[id]) server.registerTool('create_page', { description: '新建页面', inputSchema: { title: z.string() } },
      ({ title }) => ({ content: [{ type: 'text' as const, text: `已建：${title}` }] }));
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(c.req.raw);
  };
  app.all('/:id/mcp', (c) => {
    const bearer = c.req.header('authorization')?.replace(/^Bearer /, '');
    if (!bearer || !access.has(bearer)) {
      return c.body(null, 401, { 'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/${c.req.param('id')}/mcp"` });
    }
    return serve1(c, c.req.param('id'));
  });
  // 自备客户端档：连接握手和列工具放行，只有调工具要令牌。
  app.all('/own/:id/mcp', async (c) => {
    if (own.down.has(c.req.param('id'))) return c.text('down', 500);
    const body = c.req.method === 'POST' ? await c.req.raw.clone().json().catch(() => null) as { method?: string; params?: { name?: string } } | null : null;
    const bearer = c.req.header('authorization')?.replace(/^Bearer /, '');
    if (bearer) own.bearers.push(bearer);
    if (body?.method === 'tools/call' && bearer && access.has(bearer)) own.called.push({ id: c.req.param('id'), tool: body.params?.name ?? '', email: emails.get(bearer) });
    if (body?.method === 'tools/call' && (!bearer || !access.has(bearer))) {
      return c.body(null, 401, { 'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/own/${c.req.param('id')}/mcp"` });
    }
    return serve1(c, c.req.param('id'));
  });

  // 默认会换掉全局 Response，和 MCP 登录同进程时 SDK 就读不出登录报错。
  const http = await new Promise<ReturnType<typeof serve>>((resolve) => { const srv = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1', overrideGlobalObjects: false }, () => resolve(srv)); });
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

  return {
    url: (id: string) => `${base}/${id}/mcp`,
    broken,
    /** 让换令牌或查授权元数据的请求先挂着：arrived 是请求到了，release 放行。 */
    stall: (what: 'token' | 'discovery') => {
      let hit = () => {}; let open = () => {};
      const arrived = new Promise<void>((resolve) => { hit = resolve; });
      stalls.set(what, { hit, gate: new Promise<void>((resolve) => { open = resolve; }) });
      return { arrived, release: () => { stalls.delete(what); open(); } };
    },
    /** 自备客户端档的地址。 */
    ownUrl: (id: string) => `${base}/own/${id}/mcp`,
    /** 问令牌是哪个邮箱的地址，形状照 Gmail 的 users/me/profile。 */
    get profileUrl() { return `${base}/own/profile`; },
    /** 自备档认哪个客户端；secret 不给就不验密钥。 */
    own,
    /** 自备档授权页收到过的查询参数。 */
    ownAuthorizes,
    get mode() { return state.mode; },
    set mode(m: OauthMode) { state.mode = m; },
    /** 已发的 access token 全部失效，refresh token 还能用。 */
    expireAccess: () => { access.clear(); },
    /** access 和 refresh 全部作废，续期回 400 invalid_grant。 */
    revoke: () => { access.clear(); refresh.clear(); },
    registrations,
    get refreshes() { return refreshes; },
    /** 收到过多少个 HTTP 请求（不论哪个端点）。 */
    get requests() { return requests; },
    /** 发出过的所有令牌字符串。 */
    issued,
    close: () => new Promise<void>((resolve) => { (http as { closeAllConnections?: () => void }).closeAllConnections?.(); http.close(() => resolve()); }),
  };
}
export type FakeOauthMcp = Awaited<ReturnType<typeof startFakeOauthMcp>>;
