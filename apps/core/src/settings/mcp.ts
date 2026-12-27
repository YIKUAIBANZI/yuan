// 设置页「外部工具」：一个服务一行，当场连、断、移除；贴链接或 JSON 加服务；每个工具在「直接用」「先问我」之间拖。
import { basename } from 'node:path';
import type { Hono } from 'hono';
import { html } from 'hono/html';
import { z } from 'zod';
import type { McpAuthorizeResponse, McpCatalogField, McpCatalogItem, McpResponse, McpToolMode } from '@yuan/shared';
import { remoteSpec, stdioSpec, type McpHub, type PastedSpec } from '../agent/mcp.ts';
import { groupIcon, type CatalogClient, type CatalogEntry } from '../agent/mcp-catalog.ts';
import { gateOf } from '../agent/mcp-gate.ts';
import { OAUTH_CALLBACK_PATH } from '../http/board.ts';
import type { SettingsDeps } from './http.ts';

type Deps = Pick<SettingsDeps, 'mcp' | 'emit'>;

const addBody = z.strictObject({ text: z.string().trim().min(1) });
const joinBody = z.strictObject({ values: z.record(z.string(), z.string().trim()) });
const modeBody = z.strictObject({ mode: z.enum(['direct', 'ask']) });
const MODES: McpResponse['modes'] = [{ id: 'direct', label: '允许' }, { id: 'ask', label: '每次询问' }];
// 工具在元这边叫 mcp__<服务名>__<工具名>：服务名里不能有连着的两个下划线，不然拆不回来。
const NAME = /^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/;
// 网页授权只从目录走：贴进来的就算写了 oauth 也去掉。
const pasted = z.union([stdioSpec, remoteSpec.omit({ oauth: true })]);
const callbackQuery = z.object({ state: z.string().min(1), code: z.string().min(1).optional(), error: z.string().optional() })
  .refine((q) => q.code !== undefined || q.error !== undefined);

// 链接里有辨识度的那段：去掉顶级域名和 www、mcp、api 这类通用词，取最后剩下的。
const GENERIC = new Set(['www', 'mcp', 'api', 'server', 'servers', 'app', 'remote', 'sse', 'gateway', 'com', 'co', 'net', 'org', 'io']);
// 这些命令只是启动器，名字取它跑的那个包。
const RUNNERS = new Set(['npx', 'bunx', 'uvx', 'pnpm', 'npm', 'yarn', 'node', 'bun', 'deno', 'python', 'python3', 'uv', 'pipx', 'docker']);
const SUBCOMMANDS = new Set(['run', 'exec', 'dlx', 'x', 'tool']);

function nameOf(spec: PastedSpec): string {
  let raw: string;
  if ('url' in spec) {
    const labels = new URL(spec.url).hostname.split('.');
    if (labels.length > 1) labels.pop();
    raw = labels.filter((l) => !GENERIC.has(l)).at(-1) ?? labels.at(-1) ?? '';
  } else {
    const cmd = basename(spec.command);
    const pkg = RUNNERS.has(cmd) ? spec.args.find((a) => !a.startsWith('-') && !SUBCOMMANDS.has(a)) : undefined;
    raw = (pkg ?? cmd).split('/').at(-1)?.replace(/(.)@.*$/, '$1').replace(/^(mcp-server-|server-|mcp-)/, '').replace(/(-mcp-server|-mcp|-server)$/, '') ?? '';
  }
  return raw.replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'mcp';
}

/** 贴进来的一个链接或一段 JSON → [名字, 规格]；不认得回一句原因。 */
export function parsePaste(text: string, taken: Set<string>): [string, PastedSpec][] | string {
  let entries: [string | undefined, unknown][];
  if (/^https?:\/\/\S+$/.test(text)) entries = [[undefined, { url: text }]];
  else {
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { return '无法识别，请粘贴链接或 JSON 配置'; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return '无法识别，请粘贴链接或 JSON 配置';
    const o = raw as Record<string, unknown>;
    // VS Code 的 mcp.json 用 servers，别家多用 mcpServers。
    const group = o.mcpServers ?? o.servers;
    entries = 'command' in o || 'url' in o ? [[undefined, o]] : Object.entries((group ?? o) as Record<string, unknown>);
  }
  if (!entries.length) return '配置中没有服务';
  const out: [string, PastedSpec][] = [];
  for (const [given, value] of entries) {
    const spec = pasted.safeParse(value);
    if (!spec.success) return `${given ?? '这一段'} 的格式无法识别，需要包含 command 或 url`;
    if (given !== undefined && !NAME.test(given)) return `服务名 ${given} 只能用字母、数字、下划线和短横线`;
    const base = given ?? nameOf(spec.data);
    let name = base;
    for (let i = 2; taken.has(name); i++) name = `${base}${i}`;
    taken.add(name);
    out.push([name, spec.data]);
  }
  return out;
}

const via = (spec: PastedSpec) => ('command' in spec ? basename(spec.command) : new URL(spec.url).host);

// 只给名字、命令名或主机、状态和工具：参数、环境变量、请求头里可能有令牌，一律不回。
// 自带的那台有自己的设置页，权限按网站定，不在这里按工具列。
function view(hub: McpHub): McpResponse {
  const directory = hub.directory();
  const servers = hub.servers();
  return {
    servers: servers.filter((s) => !('builtin' in s.spec)).map((s) => {
      const entry = directory.flatMap((d) => d.entries).find((e) => e.id === s.name);
      return {
        name: s.name, ...(entry && { label: entry.name, ...(entry.icon && { icon: entry.icon }) }),
        via: via(s.spec as PastedSpec), state: s.state, ...(s.why && { why: s.why }),
        tools: s.tools.map(({ info, readOnly }) => ({
          name: info.name, description: info.description, mode: (info.gate ? 'ask' : 'direct') as McpToolMode,
          ...(gateOf({ name: info.name, readOnly, forced: false }) && { locked: true as const }),
        })),
      };
    }),
    // 目录里的地址不回前端：点连接时 core 自己去连。
    catalog: directory.map(({ id, name, entries, pending, ready, why }): McpCatalogItem => {
      const fields = (list: McpCatalogField[]) => list.map(({ id, label, secret }) => ({ id, label, ...(secret && { secret }) }));
      const entry = entries[0] as CatalogEntry;
      const form = 'fields' in entry ? { fields: fields(entry.fields), ...(entry.keyUrl && { keyUrl: entry.keyUrl }) }
        : entry.client ? { fields: ready ? [] : fields(entry.client.fields), keyUrl: entry.client.keyUrl, callback: hub.callbackUrl() } : {};
      const on = entries.map((e) => servers.find((x) => x.name === e.id));
      if (id === entry.id) {
        const s = on[0];
        const state = s ? (s.state === 'auth' ? 'auth' : 'connected') : pending ? 'pending' : 'available';
        return { id, name, blurb: entry.blurb, category: entry.category, ...(entry.icon && { icon: entry.icon }), ...form, state, ...(why && { why }) };
      }
      // 组的一行：说明列还没连上的那几家，名字去掉组名那段（Google 日历 → 日历）。
      const left = entries.filter((_, i) => !on[i]);
      const blurb = (left.length ? left : entries).map((e) => (e.name.startsWith(`${name} `) ? e.name.slice(name.length + 1) : e.name)).join('、');
      const state = on.some((s) => s?.state === 'auth') ? 'auth' : pending ? 'pending' : left.length ? 'available' : 'connected';
      const icon = groupIcon(id);
      return { id, name, blurb, category: entry.category, ...(icon && { icon }), ...form, state, ...(why && { why }) };
    }),
    modes: MODES,
    hint: '粘贴链接或 JSON 配置',
  };
}

export function mountMcp(app: Hono, deps: Deps): void {
  const { mcp } = deps;
  const changed = () => { deps.emit({ type: 'settings.changed', data: { key: 'mcp' } }); return view(mcp); };
  const known = (server: string) => mcp.servers().find((s) => s.name === server);

  app.get('/api/settings/mcp', (c) => c.json(view(mcp)));
  app.post('/api/settings/mcp', async (c) => {
    const body = addBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: '参数无效' }, 400);
    const specs = parsePaste(body.data.text, new Set(mcp.servers().map((s) => s.name)));
    if (typeof specs === 'string') return c.json({ error: specs }, 400);
    const failed = await mcp.add(specs);
    if (failed) return c.json({ error: `${failed.name} 连接失败：${failed.why}` }, 400);
    return c.json(changed());
  });
  // 目录里要填几格（或一格不填）的两种：拼规格直接连；或者存下主人自备的客户端，回授权页地址（形状同 /authorize）。
  app.post('/api/settings/mcp/:id/join', async (c) => {
    const id = c.req.param('id');
    const found = mcp.directory().find((d) => d.id === id);
    const entry = found?.entries[0];
    const client = entry && 'url' in entry ? entry.client : undefined;
    if (!entry || (!('fields' in entry) && !client)) return c.json({ error: '没有这个服务' }, 404);
    // 组的一行：id 是组名，不是服务名。
    if (entry.id === id && known(id)) return c.json({ error: '已经有一台同名的连接器' }, 400);
    const body = joinBody.safeParse(await c.req.json().catch(() => null));
    const need = 'fields' in entry ? entry.fields : found?.ready ? [] : (client as CatalogClient).fields;
    if (!body.success || need.some((f) => !body.data.values[f.id])) return c.json({ error: '参数无效' }, 400);
    if (!('fields' in entry)) {
      const { client_id, client_secret } = body.data.values;
      const { url, why } = await mcp.authorize(id, found?.ready ? undefined : { client_id: client_id as string, ...(client_secret && { client_secret }) });
      if (why) return c.json({ error: why }, 400);
      return c.json({ ...changed(), ...(url && { url }) } satisfies McpAuthorizeResponse);
    }
    // 拼出来的再过一遍贴规格的校验：主人填的地址可能不是 http(s)。
    let spec: PastedSpec;
    try { spec = pasted.parse(entry.spec(body.data.values)); } catch { return c.json({ error: '地址不对' }, 400); }
    const failed = await mcp.add([[id, spec]]);
    if (failed) return c.json({ error: failed.why }, 400);
    return c.json(changed());
  });
  app.post('/api/settings/mcp/:server/connect', async (c) => {
    const server = c.req.param('server');
    if (!known(server)) return c.json({ error: '没有这个服务' }, 404);
    const why = await mcp.connect(server);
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
  app.post('/api/settings/mcp/:id/authorize', async (c) => {
    const id = c.req.param('id');
    const s = known(id);
    // 目录里只认单独一家、不用自备客户端的；组的行走 /join。
    const e = mcp.directory().find((d) => d.id === id)?.entries[0];
    if (s ? !('url' in s.spec && s.spec.oauth) : !(e?.id === id && 'url' in e && !e.client)) return c.json({ error: '没有这个服务' }, 404);
    const { url, why } = await mcp.authorize(id);
    if (why) return c.json({ error: why }, 400);
    return c.json({ ...changed(), ...(url && { url }) } satisfies McpAuthorizeResponse);
  });
  // 授权服务器把主人的浏览器跳回这里：不在 /api 下，不要看板会话；防伪全靠 state。
  app.get(OAUTH_CALLBACK_PATH, async (c) => {
    const query = callbackQuery.safeParse(c.req.query());
    const done = query.success ? await mcp.finish(query.data.state, query.data) : { name: '', why: '授权已过期，请回到元重新连接' };
    if (query.success) changed();
    // html 模板会转义插进去的文字：error 是外部给的。
    return c.html(html`<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>元</title>
<style>body{margin:0;min-height:100vh;display:grid;place-content:center;text-align:center;font-family:-apple-system,BlinkMacSystemFont,system-ui,sans-serif}h1{font-size:20px;font-weight:600;margin:0 0 8px}p{margin:0;opacity:.6}</style></head>
<body><main>${done.why ? html`<h1>连接失败</h1><p>${done.why}</p>` : html`<h1>${done.name} 已连接</h1><p>可以关掉这一页了</p>`}</main><script>window.close()</script></body></html>`);
  });
  app.put('/api/settings/mcp/:server/tools/:tool', async (c) => {
    const body = modeBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: '参数无效' }, 400);
    const { server, tool } = c.req.param();
    const hit = known(server)?.tools.find((t) => t.info.name === tool);
    if (!hit) return c.json({ error: '没有这个工具' }, 404);
    if (gateOf({ name: tool, readOnly: hit.readOnly, forced: false })) return c.json({ error: '对外发送和付款的工具必须每次询问' }, 400);
    mcp.setAsk(server, tool, body.data.mode === 'ask');
    return c.json(changed());
  });
}
