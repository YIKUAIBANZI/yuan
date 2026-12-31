// 设置页「连接器」：目录里点一下就去网页登录，自己加的贴链接、命令或 JSON；每个工具在「允许」「每次询问」「禁止」之间选。
import type { Hono } from 'hono';
import { z } from 'zod';
import type { McpAddError, McpAddResponse, McpCatalogItem, McpConnectResponse, McpForm, McpResponse, McpSearchResponse, McpServerView, McpToolView } from '@yuan/shared';
import type { CatalogRow, McpHub, McpServerInfo, PastedSpec } from '../agent/mcp.ts';
import { entryIn, hostOf, seatOf, type CatalogEntry } from '../agent/mcp-catalog.ts';
import { gateOf, readsAfter } from '../agent/mcp-gate.ts';
import { OAUTH_CALLBACK_PATH } from '../http/board.ts';
import { logMemory } from '../log.ts';
import { programName } from '../platform/paths.ts';
import type { SettingsDeps } from './http.ts';
import { callbackPage } from './mcp-callback.ts';
import { inlineLogo, logoOf, readLogo } from './mcp-logos.ts';
import { parsePaste, pasted } from './mcp-paste.ts';
import { searchRegistry } from './mcp-registry.ts';

type Deps = Pick<SettingsDeps, 'mcp' | 'emit' | 'dataDir' | 'live' | 'front' | 'mcpRegistry'>;

const app1 = z.literal(true).optional();
const addBody = z.strictObject({ text: z.string().trim().min(1), name: z.string().trim().optional(), token: z.string().trim().optional(), app: app1 });
const connectBody = z.strictObject({ values: z.record(z.string(), z.string().trim()).optional(), app: app1 });
const fileBody = z.strictObject({ text: z.string().max(100_000).optional(), app: app1 });
const modeBody = z.strictObject({ tools: z.array(z.string()).min(1), mode: z.enum(['direct', 'ask', 'off']) });
const MODES: McpResponse['modes'] = [{ id: 'direct', label: '允许' }, { id: 'ask', label: '每次询问' }, { id: 'off', label: '禁止' }];
const callbackQuery = z.object({ state: z.string().min(1), code: z.string().min(1).optional(), error: z.string().optional(), error_description: z.string().optional() })
  .refine((q) => q.code !== undefined || q.error !== undefined);

const via = (spec: PastedSpec) => ('command' in spec ? programName(spec.command) : new URL(spec.url).host);

// 只给名字、命令名或主机、状态和工具：参数、环境变量、请求头里可能有令牌，一律不回。
function serverView(s: McpServerInfo, entry: CatalogEntry | undefined): McpServerView {
  // 图标按目录里的 id 存：名字碰巧一样的不能顶着人家的图标。
  const logo = entry && logoOf(seatOf(s.name).base);
  return {
    name: s.name, label: entry?.name ?? s.spec.title ?? s.name, ...(logo && { logo }), ...(entry && { blurb: entry.blurb }),
    via: via(s.spec as PastedSpec), state: s.state, ...(s.pending && { pending: s.pending }), ...(s.why && { why: s.why }), ...(s.denied && { denied: s.denied }),
    ...(s.spec.account && { account: s.spec.account }), ...(s.another && { another: s.another }),
    tools: s.tools.map(({ info, readOnly, title, off }): McpToolView => {
      const locked = gateOf({ name: info.name, readOnly, forced: false }) !== null;
      return {
        name: info.name, title, description: info.description, mode: off ? 'off' : info.gate ? 'ask' : 'direct',
        ...(locked ? { locked: true as const } : (readOnly || readsAfter(s.name, info.name)) && { readOnly: true as const }),
      };
    }),
  };
}

function formOf(entry: CatalogEntry, ready: boolean, callback: string): McpForm | undefined {
  if ('fields' in entry) return entry.fields.length ? { fields: entry.fields, ...(entry.link && { link: entry.link }) } : undefined;
  if (!entry.client) return undefined;
  const { fields, link, file, register } = entry.client;
  return { fields, link, ...(file && { file }), ...(register && { callback }), ...(ready && { ready: true as const }) };
}

// 目录里的地址不回前端，只给主机名：点连接时 core 自己去连。
function rowView({ id, name, entries, pending, connecting, file, ready, quick, why, accountOf }: CatalogRow, servers: McpServerInfo[], callback: string): McpCatalogItem {
  const entry = entries[0] as CatalogEntry;
  const on = entries.map((e) => servers.find((s) => s.name === e.id));
  const left = entries.filter((_, i) => !on[i]);
  // 组的一行：说明列还没连上的那几家，名字去掉组名那段（Google 日历 → 日历）。
  const blurb = id === entry.id ? entry.blurb
    : (left.length ? left : entries).map((e) => (e.name.startsWith(`${name} `) ? e.name.slice(name.length + 1) : e.name)).join('、');
  const logo = logoOf(accountOf ?? id), host = hostOf(entry);
  const state = file ? 'file' : pending ? 'pending' : connecting ? 'connecting' : on.some((s) => s?.state === 'auth') ? 'auth' : left.length ? 'available' : 'connected';
  // 要去网页登录的，都连上了就没什么可填的；填令牌的随时能换一份。
  const form = state === 'connected' && 'url' in entry ? undefined : formOf(entry, ready, callback);
  const keywords = [...new Set(entries.flatMap((e) => e.keywords ?? []))].join(' ');
  return {
    id, name, blurb, category: entry.category, ...(logo && { logo }), ...(host && { host }), ...(keywords && { keywords }),
    ...(entries.some((e) => e.popular) && { popular: true as const }), ...(form && { form }), ...(quick && { quick: true as const }),
    state, ...(why && { why }), ...(accountOf && { accountOf }),
  };
}

// 自带的那台有自己的设置页，权限按网站定，不在这里按工具列。
function view(hub: McpHub): McpResponse {
  const directory = hub.directory();
  const servers = hub.servers();
  const entries = directory.flatMap((d) => d.entries);
  return {
    servers: servers.filter((s) => !('builtin' in s.spec)).map((s) => serverView(s, entries.find((e) => e.id === s.name))),
    catalog: directory.filter((row) => !row.used).map((row) => rowView(row, servers, hub.callbackUrl())),
    modes: MODES,
    hint: '链接、命令或 JSON 配置',
  };
}

export function mountMcp(app: Hono, deps: Deps): void {
  const { mcp } = deps;
  const changed = () => { deps.emit({ type: 'settings.changed', data: { key: 'mcp' } }); return view(mcp); };
  const known = (server: string) => mcp.servers().find((s) => s.name === server);

  app.get('/api/settings/mcp', (c) => c.json(view(mcp)));
  app.get('/api/settings/mcp/logo/:file', (c) => {
    const logo = readLogo(c.req.param('file'));
    if (!logo) return c.notFound();
    return c.body(logo.data, 200, { 'content-type': logo.type, 'cache-control': 'private, max-age=86400' });
  });
  app.get('/api/settings/mcp/search', async (c) => {
    const q = (c.req.query('q') ?? '').trim();
    if ([...q].length < 2) return c.json({ results: [] } satisfies McpSearchResponse);
    const hosts = [...mcp.directory().flatMap((d) => d.entries.map(hostOf)), ...mcp.servers().map((s) => hostOf(s.spec))];
    try {
      return c.json({ results: await searchRegistry(q, new Set(hosts.filter((h) => h !== undefined)), deps.mcpRegistry) } satisfies McpSearchResponse);
    } catch (error) {
      logMemory(deps.dataDir, deps.live.config.timezone, { type: 'mcp_registry_failed', text: String(error).slice(0, 300), cause: String((error as Error).cause ?? '') });
      return c.json({ error: '无法连接 MCP 登记处' }, 502);
    }
  });
  app.post('/api/settings/mcp', async (c) => {
    const body = addBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: '参数无效' }, 400);
    const { text, name, token, app: fromApp } = body.data;
    const directory = mcp.directory();
    // 目录里的名字（连同再登录一个账号用的 -n）只有贴的真是那一家才能用；组的名字谁都不能用。
    const entries = directory.filter((d) => !d.accountOf).flatMap((d) => d.entries);
    const taken = (name: string, spec: PastedSpec) => {
      if (known(name)) return true;
      const entry = entryIn(entries, name);
      return (directory.some((d) => d.id === seatOf(name).base && d.entries[0]?.id !== d.id) || (entry !== undefined && hostOf(entry) !== hostOf(spec))) && 'catalog';
    };
    const servers = parsePaste(text, taken, { ...(name && { name }), ...(token && { token }) });
    if (typeof servers === 'string') return c.json({ error: servers }, 400);
    const joined = await mcp.add(servers, fromApp);
    const failed = servers.flatMap((s, i) => { const why = joined[i]?.why; return why ? [{ name: s.title ?? s.name, why }] : []; });
    if (failed.length === servers.length) {
      const error = failed.length === 1 ? failed[0]?.why as string : failed.map((f) => `${f.name}：${f.why}`).join('；');
      return c.json({ error, ...(joined.length === 1 && joined[0]?.token && { token: true as const }) } satisfies McpAddError, 400);
    }
    const url = joined[0]?.url;
    return c.json({ ...changed(), ...(url && { url }), added: servers.filter((_, i) => !joined[i]?.why).map((s) => s.name), failed } satisfies McpAddResponse);
  });
  app.post('/api/settings/mcp/:id/connect', async (c) => {
    const id = c.req.param('id');
    const have = known(id);
    const row = mcp.directory().find((d) => d.id === id);
    const entry = row?.entries[0];
    if (!have && !entry) return c.json({ error: '没有这个服务' }, 404);
    const body = connectBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: '参数无效' }, 400);
    const { values, app: fromApp } = body.data;
    const by = { ...(fromApp && { app: fromApp }) };
    const lacks = (fields: { id: string }[]) => fields.some((f) => !values?.[f.id]);
    const join = () => {
      if (have && !values) return mcp.connect(id, by);
      if (!entry) return '参数无效';
      if ('fields' in entry) {
        if (!values && entry.login) return mcp.use(id, { ...entry.spec({}), login: entry.login } as PastedSpec);
        if (lacks(entry.fields)) return '参数无效';
        // 拼出来的再过一遍贴规格的校验：主人填的地址可能不是 http(s)。
        let spec: PastedSpec;
        try { spec = pasted.parse(entry.spec(values ?? {})); } catch { mcp.miss(id, '地址无效'); return '地址无效'; }
        return mcp.use(id, spec);
      }
      if (!entry.client || ((row?.ready || row?.pending) && !values)) return mcp.connect(id, by);
      if (lacks(entry.client.fields)) return '参数无效';
      const { client_id, client_secret } = values as Record<string, string>;
      return mcp.connect(id, { ...by, client: { client_id: client_id as string, ...(client_secret && { client_secret }) } });
    };
    const joined = await join();
    const next = changed();
    if (typeof joined === 'string') return c.json({ error: joined }, 400);
    if (joined.why) return c.json({ error: joined.why }, 400);
    return c.json({ ...next, ...(joined.url && { url: joined.url }) } satisfies McpConnectResponse);
  });
  app.delete('/api/settings/mcp/:id/connect', async (c) => {
    const id = c.req.param('id');
    if (!known(id) && !mcp.directory().some((d) => d.id === id)) return c.json({ error: '没有这个服务' }, 404);
    await mcp.cancel(id);
    return c.json(changed());
  });
  app.post('/api/settings/mcp/:id/file', async (c) => {
    const id = c.req.param('id');
    const entry = mcp.directory().find((d) => d.id === id)?.entries[0];
    if (!entry || !('url' in entry) || !entry.client?.file) return c.json({ error: '没有这个服务' }, 404);
    const body = fileBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: '参数无效' }, 400);
    const why = await mcp.file(id, body.data);
    const next = changed();
    return why ? c.json({ error: why }, 400) : c.json(next);
  });
  app.post('/api/settings/mcp/:server/disconnect', async (c) => {
    const server = c.req.param('server');
    if (!known(server)) return c.json({ error: '没有这个服务' }, 404);
    await mcp.disconnect(server);
    return c.json(changed());
  });
  app.delete('/api/settings/mcp/:server', async (c) => {
    const server = c.req.param('server');
    const s = known(server);
    if (!s) return c.json({ error: '没有这个服务' }, 404);
    if ('builtin' in s.spec) return c.json({ error: '内置连接器只能关闭，不能移除' }, 400);
    await mcp.remove(server);
    return c.json(changed());
  });
  app.put('/api/settings/mcp/:server/tools', async (c) => {
    const body = modeBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: '参数无效' }, 400);
    const server = c.req.param('server');
    const s = known(server);
    if (!s || body.data.tools.some((name) => !s.tools.some((t) => t.info.name === name))) return c.json({ error: '没有这个工具' }, 404);
    mcp.setMode(server, body.data.tools, body.data.mode);
    return c.json(changed());
  });
  // 授权服务器把主人的浏览器跳回这里：不在 /api 下，不要看板会话；防伪全靠 state。
  app.get(OAUTH_CALLBACK_PATH, async (c) => {
    const query = callbackQuery.safeParse(c.req.query());
    if (!query.success) return c.html(callbackPage({ name: '', why: '授权已过期，请回到元重新连接' }));
    const { name, id, why, app: fromApp } = await mcp.finish(query.data.state, query.data);
    changed();
    if (fromApp && !why) deps.front?.();
    const row = mcp.directory().find((d) => d.id === id);
    const logo = row && inlineLogo(row.accountOf ?? id);
    return c.html(callbackPage({ name, ...(logo && { logo }), ...(why && { why }) }));
  });
}
