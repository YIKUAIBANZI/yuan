// 连接器设置接口的搭法：真的 McpHub + 路由，钥匙串换成内存里的一张表。
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import type { McpResponse } from '@yuan/shared';
import { startMcp, type Builtin, type McpHub } from '../src/agent/mcp.ts';
import type { CatalogEntry } from '../src/agent/mcp-catalog.ts';
import type { Approver } from '../src/agent/brain/types.ts';
import type { ToolEnv } from '../src/agent/types.ts';
import type { BlobStore } from '../src/secrets.ts';
import { startFakeOauthMcp, type FakeTool } from './fakes/fake-oauth-mcp.ts';
import { mountMcp } from '../src/settings/mcp.ts';
import type { Live } from '../src/settings/store.ts';

export const HEADER = '# 外部工具\n# 主人手写的说明\n';
export const toolEnv = { config: { agent: { name: '元' } }, turn: { who: { of: 'main', name: '主对话' }, turnId: 'turn-1', threadId: 'th', via: 'web', signal: new AbortController().signal } } as unknown as ToolEnv;

export function memoryBlob() {
  const items = new Map<string, string>();
  const store: BlobStore = { get: async (a) => items.get(a), set: async (a, t) => { items.set(a, t); }, delete: async (a) => { items.delete(a); } };
  return { items, store };
}

export function mcpData(yaml = HEADER) {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-smcp-'));
  mkdirSync(join(dataDir, 'config'));
  writeFileSync(join(dataDir, 'config/mcp.yaml'), yaml);
  return { dataDir, blob: memoryBlob(), file: () => readFileSync(join(dataDir, 'config/mcp.yaml'), 'utf8') };
}
export type McpData = ReturnType<typeof mcpData>;

export type Reply = McpResponse & { url?: string; added?: string[]; failed?: { name: string; why: string }[]; error?: string; token?: true; results?: unknown[] };
type Options = { catalog?: CatalogEntry[]; approve?: Approver; builtins?: Builtin[]; env?: NodeJS.ProcessEnv; mcpRegistry?: string; openUrl?: (url: string) => Promise<void>; profileUrl?: string };

export async function bootMcp(cleanups: (() => unknown)[], d: McpData, o: Options = {}) {
  const logs: object[] = []; const events: string[] = []; const raws: string[] = [];
  let changes = 0; let fronts = 0;
  const hub: McpHub = await startMcp({
    callbackUrl: () => 'http://localhost:1/oauth/callback', dataDir: d.dataDir, env: o.env ?? { PATH: process.env.PATH, HOME: d.dataDir },
    log: (e) => logs.push(e), approve: o.approve ?? (async () => ({ allow: false, reason: '' })), secrets: d.blob.store, changed: () => { changes++; },
    ...(o.catalog && { catalog: o.catalog }), ...(o.builtins && { builtins: o.builtins }), ...(o.openUrl && { openUrl: o.openUrl }), ...(o.profileUrl && { profileUrl: o.profileUrl }),
  });
  cleanups.push(() => hub.close());
  const app = new Hono();
  mountMcp(app, { mcp: hub, emit: (e) => events.push(e.type), dataDir: d.dataDir, live: { config: { timezone: 'Asia/Shanghai' } } as Live, front: () => { fronts++; }, ...(o.mcpRegistry && { mcpRegistry: o.mcpRegistry }) });
  /** path 是 /api/settings/mcp 后面那段；回调页写全路径。 */
  const req = async (method: string, path: string, body?: object) => {
    const r = await app.request(path.startsWith('/oauth') ? path : `/api/settings/mcp${path}`, { method, ...(body && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) });
    const raw = await r.text(); raws.push(raw);
    return { status: r.status, raw, body: (raw.startsWith('{') ? JSON.parse(raw) : {}) as Reply };
  };
  const connect = (id: string, body: { values?: Record<string, string>; app?: true } = {}) => req('POST', `/${id}/connect`, body);
  /** 主人在授权页上点完：跟着对方的 302 回到回调地址。 */
  const grant = async (url: string) => {
    const hop = await fetch(url, { redirect: 'manual' });
    const to = new URL(hop.headers.get('location') as string);
    return req('GET', to.pathname + to.search);
  };
  const row = async (id: string) => (await req('GET', '')).body.catalog.find((c) => c.id === id);
  const server = async (name: string) => (await req('GET', '')).body.servers.find((x) => x.name === name);
  const names = () => hub.tools(toolEnv).map((t) => t.name);
  const run = async (name: string, args: object) => {
    const tool = hub.tools(toolEnv).find((t) => t.name === name);
    if (!tool) throw new Error(`没有工具 ${name}`);
    return ((await tool.execute('1', args as never)) as { content: { text: string }[] }).content[0]?.text ?? '';
  };
  return { hub, app, logs, events, raws, req, connect, grant, row, server, names, run, changes: () => changes, fronts: () => fronts };
}

const GOOGLE_TOOLS: Record<string, FakeTool[]> = {
  gmail: [['send_message', '发信', '发信'], ['search_threads', '搜索', '搜索', true]],
  'google-calendar': [['list_events', '日程', '日程', true]],
};
const GOOGLE_NEEDS: Record<string, Record<string, string[]>> = { gmail: { send_message: ['mail'], search_threads: ['mail'] }, 'google-calendar': { list_events: ['cal'] } };
/** 邮箱 a@x.com 自己建的客户端：只有这个账号能用它授权。 */
export const googleClient = (user: string) => ({ values: { client_id: `client-${user}`, client_secret: `s-${user}` } });
export const googleClientFile = (user: string) => JSON.stringify({ installed: { client_id: `client-${user}`, client_secret: `s-${user}` } });

/** Google 那一组（两家）加假授权服务器，a、b、c 三个账号各有各的客户端。 */
export async function googleAccounts(cleanups: (() => unknown)[], yaml?: string) {
  const oauth = await startFakeOauthMcp(GOOGLE_TOOLS);
  cleanups.push(() => oauth.close());
  for (const u of ['a', 'b', 'c']) oauth.own.clients.set(`client-${u}`, { secret: `s-${u}`, user: `${u}@x.com` });
  const d = mcpData(yaml);
  const catalog = (['gmail', 'google-calendar'] as const).map((id): CatalogEntry => ({ id, name: id === 'gmail' ? 'Gmail' : 'Google 日历', blurb: id, category: '甲', url: oauth.ownUrl(id), client: {
    fields: [{ id: 'client_id', label: '客户端 ID' }, { id: 'client_secret', label: '客户端密钥', secret: true }], link: { label: '打开 Google', url: 'https://example.test/personal' }, file: { hint: '下载 JSON', label: 'JSON 文件' },
    scope: 'mail cal', group: { id: 'google', name: 'Google', chooser: 'https://pick.test/?continue=' }, params: { access_type: 'offline', prompt: 'consent' }, needs: GOOGLE_NEEDS[id] as Record<string, string[]>,
  } }));
  const boot = (o: Options = {}) => bootMcp(cleanups, d, { catalog, profileUrl: oauth.profileUrl, ...o });
  /** 在 row 这一行用 user 的客户端登录 user 的账号。 */
  const signIn = async (c: Awaited<ReturnType<typeof boot>>, row: string, user: string) => {
    oauth.own.email = `${user}@x.com`;
    return c.grant((await c.connect(row, googleClient(user))).body.url as string);
  };
  return { oauth, d, catalog, boot, signIn };
}
