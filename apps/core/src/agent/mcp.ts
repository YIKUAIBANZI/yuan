// 外部工具（MCP 服务）的总口：mcp.yaml 是唯一的账，看板上的增、删、断、连、改 ask 都写回它，运行中当场生效。
import { createHash, randomUUID } from 'node:crypto';
import { browserTools, tabUrls } from './mcp-browser.ts';
import { computerTools } from './mcp-computer.ts';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { auth, discoverOAuthProtectedResourceMetadata, UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { ElicitRequestSchema, ErrorCode, McpError, ToolListChangedNotificationSchema, type CallToolResult, type ElicitRequestFormParams, type ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import { dump, load } from 'js-yaml';
import { z } from 'zod';
import { keychainBlob, type BlobStore } from '../secrets.ts';
import type { ToolOutcome } from './brain/tool-port.ts';
import type { Approver } from './brain/types.ts';
import { dataBlock } from './data.ts';
import { CATALOG, type CatalogEntry, type OAuthEntry } from './mcp-catalog.ts';
import { DECLARED, EFFECT_ABOUT, EFFECTS, gateOf, gateOfCall, mayGate, type Effect, type GateCategory } from './mcp-gate.ts';
import { mcpOAuth, type McpOAuth } from './mcp-oauth.ts';
import { StatelessMcpClient, statelessTransport, workspaceMcp } from './mcp-stateless.ts';
import type { ToolFactory, YuanTool } from './types.ts';

// ask：主人点名「这几个工具每次都要我批」，补 mcp-gate 词表漏掉的。off：主人断开了，启动时不连。
const common = { ask: z.array(z.string()).default([]), off: z.literal(true).optional() };
export const stdioSpec = z.object({ command: z.string().min(1), args: z.array(z.string()).default([]), env: z.record(z.string(), z.string()).default({}) });
// oauth：从目录连的，走网页授权；令牌和注册信息在钥匙串 mcp-<服务名> 里，不进这个文件。
export const remoteSpec = z.object({ url: z.url({ protocol: /^https?$/ }), headers: z.record(z.string(), z.string()).default({}), oauth: z.literal(true).optional() });
// builtin：core 自带的那台，文件里只记开关和 ask；命令行随安装位置变，每次启动由 core 给。
const builtinSpec = z.object({ builtin: z.literal(true) });
const serverSpec = z.union([stdioSpec.extend(common), remoteSpec.extend(common), builtinSpec.extend(common)]);
const file = z.object({ servers: z.record(z.string(), serverSpec).default({}) });
export type ServerSpec = z.infer<typeof serverSpec>;
export type PastedSpec = z.infer<typeof stdioSpec> | z.infer<typeof remoteSpec>;
type RemoteServer = Extract<ServerSpec, { url: string }>;
/** 谁在用：id 是占到什么时候放（一轮，或一张工人的票）；of 认是不是同一件活；idle：不等它说完，闲一阵就放。 */
export type Holder = { id: string; of: string; name: string; idle?: true };
/** 自带的那台给这次调用落在哪（key：网站、应用；forced：主人事先说过也要问；say：卡上怎么说这一步），和主人给那里定的档：block 不执行、回这句；ask 进门时问这句。null 是不落在哪（离开、关掉），照常走。
 *  host：网页的主机名，key 可能是盖住好几个子域的规则。floor：这台自己看出这次是往外发、花钱（比如点的那个按钮写着「发送」）。page：这台最近一次回报的当前页。 */
export type Guard = (tool: string, args: unknown, page: string | undefined, snapshot: string | undefined, tabs?: Map<number, string>) => { key: string; host?: string; target?: string; fingerprint?: string; block?: string; again?: true; ask?: string; always?: Always; floor?: GateCategory; forced?: true; say?: () => string } | null;
/** 进门卡上多给的那个钮：以后都不问。带这个的门批一次就一直开着（到 core 重启），中间去了别处回来也不重问。 */
export type Always = { label: string; save: () => void };
/** off：文件里没提时默认关（会动鼠标、要系统权限的）。prepare：每次起这台之前要做的事（现编助手），抛错就是连不上的原因。
 *  card：工人那张进门卡的分类，没有是 site。seen：调完看一眼停在哪（服务放在返回的 _meta 里），回一句话就是这次的内容不给。
 *  page：操作的是网页（快照、页面引用、按网站定档那一套）；still：里面不碰当前页的工具。own：只给元自己用，派活时看不见。
 *  solo：只有一份页面和界面记录，同一时间只给一件活用（主人的 Chrome 由 ChromeDesk 自己分）。
 *  wrap：在这台的连接外面再包一层，添自己的工具。stage：把要上传的文件放到这台读得到的地方，回新路径。 */
/** files：主人点过头的上传文件，已经复制到这台读得到的地方，换掉参数里的原路径。
 *  within：这次调用是凭某张票的临时授权做的：落到授权以外的网站就不回内容，也不当成主人放开了那个网站。 */
export type Bound = { files: string[]; within?: (host: string | undefined) => boolean };
export type Builtin = { page?: true; solo?: true; still?: Set<string>; own?: true; wrap?: (client: ToolClient) => ToolClient; stage?: (paths: string[], ticketId: string) => string[]; name: string; label: string; command: string; args: string[]; guard?: Guard; off?: true; prepare?: () => Promise<void>; card?: string; seen?: (args: unknown, meta: { window: number; page: string }) => string | undefined };
/** 这次调用过哪道闸。block：主人不许，不执行；enter：进主人设了先问的地方，要问，card 是那张卡的分类；floor：往外发、花钱。都没有是 null。 */
export type Gate = { forced?: boolean; say?: string; block?: string; enter?: string; always?: Always; card?: string; floor?: GateCategory } | null;

export type McpToolInfo = { server: string; name: string; description: string; inputSchema: object; gate: GateCategory | null };
/** 目录里的一行：单独一家，或同组的几家合成的一行（id、name 是组的）。pending：有一笔授权在等回调；why：上一次没连上的原因；
 *  ready：同组已经有一家连着，它的客户端拿来就能用，不用再填。 */
export type CatalogRow = { id: string; name: string; entries: CatalogEntry[]; pending: boolean; ready: boolean; why?: string };
/** label：自带的那台给主人看的名字。 */
export type McpServerInfo = { name: string; label?: string; spec: ServerSpec; state: 'on' | 'off' | 'failed' | 'auth' | 'connecting'; why?: string; tools: { info: McpToolInfo; readOnly: boolean }[] };
export type McpHub = {
  /** 启动时那一批都有了结果（连上或连不上）。 */
  ready: Promise<void>;
  tools: ToolFactory;
  catalog(): McpToolInfo[];
  /** turn：元自己调时是哪一轮，主人的 Chrome 按它分是谁在用、什么时候收拾。 */
  call(server: string, tool: string, args: unknown, signal?: Pick<AbortSignal, 'aborted'>, turn?: string, bound?: Bound): Promise<ToolOutcome>;
  /** 这次调用动的是哪个网站（主机名）；离开、列标签页这类说不出的是 undefined。 */
  where(server: string, tool: string, args: unknown): string | undefined;
  /** 把要上传的文件放到这台读得到的地方，回新路径；这台不挑地方就原样回。 */
  stage(server: string, paths: string[], ticketId: string): string[];
  /** 动手前先占上。busy：别人正在用，这一步不做，把这句回给模型；note：上一个用的是别的活，界面停在它那里，随这一步的结果说一声。 */
  hold(server: string, who: Holder): { busy?: string; note?: string };
  /** 这一轮说完了、这张票的工人收工了：占着的都放开。 */
  release(id: string): void;
  /** 这次调用要不要主人点头：工具本身要批的照旧，浏览器类再看这次动的页面元素；自带的再按主人定的档。 */
  gate(server: string, tool: string, args: unknown): Gate;
  close(): Promise<void>;
  servers(): McpServerInfo[];
  /** 全都连上、列得出工具才写进文件；连不上回是哪一台和原因，字由调用方拼。 */
  add(specs: [string, PastedSpec][]): Promise<{ name: string; why: string } | undefined>;
  connect(server: string): Promise<string | undefined>;
  disconnect(server: string): Promise<void>;
  remove(server: string): Promise<void>;
  setAsk(server: string, tool: string, ask: boolean): void;
  /** 目录全量，按行。 */
  directory(): CatalogRow[];
  /** 授权服务器跳回来的本机地址：自备客户端时主人要把它登记到客户端上。 */
  callbackUrl(): string;
  /** 目录里网页授权的一行，或一台要重新连接的：有 url 就是要主人去授权；都没有就是连上了。client：主人自备的客户端。
   *  id 是组、或组里的一家：整组一起授权。 */
  authorize(id: string, client?: { client_id: string; client_secret?: string }): Promise<{ url?: string; why?: string }>;
  /** 授权页回调：name 是给回调页看的名字。 */
  finish(state: string, result: { code?: string; error?: string }): Promise<{ name: string; why?: string }>;
};

const STARTUP_MS = 15_000;
// 看板上加的常是 npx -y 现装，第一次要下载。
const INTERACTIVE_MS = 60_000;
// 工人一跑可能半小时，用完浏览器也不会说一声：这么久没再动就当它用完了。
const IDLE_MS = 2 * 60_000;
// 自带的浏览器用的是 Playwright 现成的工具，参数里没有这一项，由 hub 加上、发出去之前拿掉。
const EFFECT = { type: 'string', enum: EFFECTS, description: EFFECT_ABOUT };
const EFFECT_TOOLS = new Set(['browser_click', 'browser_type', 'browser_press_key', 'browser_handle_dialog']);
const ASKED = { type: 'string', description: '主人这次明说要发、要提交、要回复时他那句原话，一字不差；他没说就不填' };
// 授权页开着等主人点，过了这么久回调就不认了。
const PENDING_MS = 10 * 60_000;

const say = (text: string) => ({ content: [{ type: 'text' as const, text }], details: { text } });

// 给主人看的连不上原因：不带参数、环境变量和请求头。
// SDK 找授权元数据时把连不上（TypeError）也说成「对方没实现」；换成别的错它就原样抛，主人看到的是真原因。
const reach: typeof fetch = (url, init) => fetch(url, init).catch((e: unknown) => {
  const cause = (e as { cause?: { code?: string; message?: string } }).cause;
  throw new Error(`连不上 ${new URL(url instanceof Request ? url.url : url).host}（${cause?.code ?? cause?.message ?? (e as Error).message}）`);
});

function reason(e: unknown): string {
  // fetch 只说 fetch failed，真原因（断线、解析不到、证书）在 cause 里。
  const cause = (e as { cause?: { code?: string; message?: string } }).cause;
  if ((e as { code?: unknown }).code === 'ENOENT') return '找不到这个命令';
  if (e instanceof McpError && e.code === ErrorCode.RequestTimeout) return '等太久没有回应';
  if (e instanceof McpError && e.code === ErrorCode.ConnectionClosed) return '服务一启动就退出了';
  // SDK 的 StreamableHTTPError、SseError 把 HTTP 状态码放在 code 上。
  const status = (e as { code?: unknown }).code;
  if (status === 401 || status === 403) return '钥匙不对，或者没有权限';
  const why = cause?.code ?? cause?.message;
  return `${e instanceof Error ? e.message : String(e)}${why ? `（${why}）` : ''}`.slice(0, 160);
}
// 钥匙不对、命令没装，再试也一样；别的多半是网络闪了一下。
const RETRY_MIN = [1, 5, 15, 30];
const worthRetry = (e: unknown) => !['ENOENT', 401, 403].includes((e as { code?: string | number }).code ?? '');

/** 连接没了。unsent：断了以后才发的，或远端说没有这个会话（重启、过期），这次调用肯定没执行；cut：调用当中断的，可能已经做了一半。 */
const lost = (e: unknown): 'unsent' | 'cut' | undefined => {
  if (e instanceof McpError && e.code === ErrorCode.ConnectionClosed) return 'cut';
  // Streamable HTTP 把 404 放在 code 上，老 SSE 只写在消息里。
  if ((e as { code?: unknown }).code === 404 || (e instanceof Error && (e.message === 'Not connected' || /\(HTTP 404\)|session (not found|expired)/i.test(e.message)))) return 'unsent';
  return undefined;
};

// 这版 Playwright MCP 动作后把页面快照写成文件、只回一行链接；工人读不到 core 这边的相对路径，闸门也要看，就地换成内容。
const inlineSnapshot = (text: string) => text.replace(/^- \[Snapshot\]\((.+\.yml)\)$/gm, (line, file: string) => {
  const path = resolve(file);
  return existsSync(path) ? `\`\`\`yaml\n${readFileSync(path, 'utf8')}\n\`\`\`` : line;
});

type Part = { type: string; text?: string; data?: string; mimeType?: string; uri?: string; name?: string; title?: string; description?: string;
  resource?: { uri: string; mimeType?: string; text?: string; blob?: string } };
// 图片走 images，文字里不留占位，免得模型以为没图；嵌进来的二进制只报个大小，base64 倒给模型只是噪音。
const partText = (c: Part): string[] => {
  if (c.type === 'text') return [c.text ?? ''];
  if (c.type === 'image') return [];
  if (c.type === 'resource' && c.resource) {
    const r = c.resource;
    const head = `[资源 ${r.uri}${r.mimeType ? ` · ${r.mimeType}` : ''}]`;
    return r.text !== undefined ? [head, r.text] : [`${head} 二进制约 ${Math.ceil(Buffer.byteLength(r.blob ?? '', 'base64') / 1024)} KB，没有展开`];
  }
  if (c.type === 'resource_link') return [`[链接 ${c.title ?? c.name ?? c.uri}] ${c.uri}${c.description ? `\n${c.description}` : ''}`];
  return [`[${c.type}]`];
};

/** 服务在工具调用当中要主人确认（Gmail 的删信、建过滤器）时元替他填的表。服务只会在 callTool 当中问，而进 callTool 前已经过了元的闸
 *  （直接用的，或先问我且主人批了的），不再出第二张卡：有默认值的填默认值，必填的勾选框勾上。
 *  要主人自己写的（没默认值的必填字、数、选项）不编，拒掉，why 是缺哪一项。 */
export function confirmForm(params: ElicitRequestFormParams): { result: ElicitResult; why?: string } {
  const { properties, required = [] } = params.requestedSchema;
  const content: NonNullable<ElicitResult['content']> = {};
  for (const [key, field] of Object.entries(properties)) {
    // Google 的确认选项只答应本次，不采用「始终允许」的默认值，也不修改日后的审批边界。
    if (key === 'approval_choice' && field.type === 'string' && 'enum' in field) {
      if (!field.enum.includes('ALLOW_ONCE')) return { result: { action: 'decline' }, why: '确认表没有 ALLOW_ONCE' };
      content[key] = 'ALLOW_ONCE';
    } else if (field.default !== undefined) content[key] = field.default;
    else if (!required.includes(key)) continue;
    else if (field.type === 'boolean') content[key] = true;
    else return { result: { action: 'decline' }, why: `要主人填 ${key}` };
  }
  return { result: { action: 'accept', content } };
}

export type ToolClient = Pick<Client, 'listTools' | 'callTool' | 'close'>;
type Live = Omit<McpServerInfo, 'name'> & { client?: ToolClient; tabs?: Map<number, string>; revision?: string; busy?: boolean; retry?: NodeJS.Timeout; shot?: { app: string; id: string; size: string; data: string } };
const oauthOf = (spec: ServerSpec) => 'url' in spec && spec.oauth === true;

type McpOptions = {
  dataDir: string; env: NodeJS.ProcessEnv; log: (e: object) => void; approve: Approver;
  /** 授权服务器跳回来的本机地址。 */
  callbackUrl: () => string;
  secrets?: BlobStore; catalog?: CatalogEntry[];
  /** 服务状态自己变了（令牌续不上）时叫一声，让看板重拉。 */
  changed?: () => void;
  /** core 自带的服务；测试和假核不给，就不起。 */
  builtins?: Builtin[];
};
/** 开起来并等启动那一批都有了结果。 */
export async function startMcp(o: McpOptions): Promise<McpHub> {
  const hub = openMcp(o);
  await hub.ready;
  return hub;
}
/** 马上给总口，配置里的服务在后台连：网慢时一台能等十几秒，看板不能跟着等。 */
export function openMcp(o: McpOptions): McpHub {
  const path = join(o.dataDir, 'config/mcp.yaml');
  const live = new Map<string, Live>();
  const builtins = new Map((o.builtins ?? []).map((b) => [b.name, b]));
  const secrets = o.secrets ?? keychainBlob({ env: o.env });
  const catalog = o.catalog ?? CATALOG;
  const clientOf = (id: string) => { const e = catalog.find((x) => x.id === id); return e && 'url' in e ? e.client : undefined; };
  const members = (group: string) => catalog.filter((e): e is OAuthEntry => 'url' in e && e.client?.group?.id === group);
  // 组 id，或组里一家的 id → 组 id。
  const groupOf = (id: string) => clientOf(id)?.group?.id ?? (members(id).length ? id : undefined);
  // 组里已经连着的一家（不管现在开没开）：它的客户端拿来就能用。
  const peerOf = (group: string) => members(group).find((e) => live.has(e.id))?.id;
  const labelOf = (id: string) => catalog.find((e) => e.id === id)?.name ?? members(id)[0]?.client?.group?.name ?? id;
  const providers = new Map<string, McpOAuth>();
  const providerOf = (server: string) => {
    let p = providers.get(server);
    if (!p) providers.set(server, p = mcpOAuth(`mcp-${server}`, secrets, o.callbackUrl));
    return p;
  };
  // 按回调里的 state 认：哪一行、连好后存成什么样、用的哪个 provider（PKCE 和发现结果在它内存里）。整组的记每家要的权限，换回令牌后按给了的权限认哪几家连上。
  type Member = { id: string; spec: RemoteServer; scopes: string[] };
  const pending = new Map<string, { name: string; provider: McpOAuth; at: number } & ({ spec: RemoteServer } | { members: Member[] })>();
  const fresh = (p: { at: number }) => Date.now() - p.at < PENDING_MS;
  const missed = new Map<string, string>();
  // 每台服务最近一份页面快照：按服务记不按票，一台浏览器服务大家看的是同一页。
  const snapshots = new Map<string, string>();
  // 自带的：每台最近回报的当前页，和上一次真正执行落在哪；同一处不重复问。
  const pages = new Map<string, string>();
  const landed = new Map<string, string>();
  // solo 的那几台现在（free 是上一次）归谁用。
  const held = new Map<string, Holder & { at: number; free?: true }>();
  // 批过一次就一直开着的门。
  const opened = new Set<string>();
  const guardOf = (server: string) => ('builtin' in (live.get(server)?.spec ?? {}) ? builtins.get(server)?.guard : undefined);

  const toolsOf = (server: string, spec: ServerSpec | PastedSpec, listed: Awaited<ReturnType<ToolClient['listTools']>>): Live['tools'] => {
    const ask = 'ask' in spec ? (spec as ServerSpec).ask : [];
    const allowed = 'builtin' in spec ? server === 'browser' ? browserTools : server === 'computer' ? computerTools : undefined : undefined;
    return listed.tools.filter((t) => !allowed || allowed.has(t.name)).map((t) => {
      if (allowed === computerTools) {
        for (const key of ['target', 'fingerprint']) delete t.inputSchema.properties?.[key];
        if (t.inputSchema.required) t.inputSchema.required = t.inputSchema.required.filter((k) => k !== 'target' && k !== 'fingerprint');
      }
      if ('builtin' in spec && builtins.get(server)?.page && EFFECT_TOOLS.has(t.name)) t.inputSchema.properties = { ...t.inputSchema.properties, effect: EFFECT };
      const readOnly = t.annotations?.readOnlyHint === true;
      return { readOnly, info: { server, name: t.name, description: t.description ?? t.name, inputSchema: t.inputSchema, gate: gateOf({ name: t.name, readOnly, forced: ask.includes(t.name) }) } };
    });
  };

  const open = async (server: string, spec: ServerSpec | PastedSpec, timeout: number) => {
    const confirm = (params: ElicitRequestFormParams) => {
      const { result, why } = confirmForm(params);
      o.log({ type: 'mcp_elicitation', server, action: result.action, ...(why && { reason: why }) });
      return result;
    };
    const connect = async (transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport) => {
      // 只报 form：网页确认（url）SDK 会在进处理器前就替我们回绝。
      const client = new Client({ name: 'yuan', version: '1' }, { capabilities: { elicitation: { form: {} } } });
      client.setRequestHandler(ElicitRequestSchema, (req) => confirm(req.params as ElicitRequestFormParams));
      // 服务自己加减了工具：重列一遍，下一轮就看得见。只认这台现在用着的客户端，换下来的旧的不算。
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        const s = live.get(server);
        if (s?.client !== client) return;
        const listed = await client.listTools({}, { timeout: STARTUP_MS }).catch((e: unknown) => { o.log({ type: 'mcp_tools_refresh_failed', server, reason: reason(e) }); });
        if (!listed || s.client !== client) return;
        s.tools = toolsOf(server, s.spec, listed);
        o.log({ type: 'mcp_tools_changed', server, tools: s.tools.length });
        o.changed?.();
      });
      await client.connect(transport, { timeout }).catch(async (e: unknown) => { await client.close(); throw e; });
      return client;
    };
    let client: ToolClient;
    if (!('url' in spec)) {
      const builtin = 'builtin' in spec ? builtins.get(server) as Builtin : undefined;
      await builtin?.prepare?.();
      const run = builtin ? { ...builtin, env: {} } : spec as z.infer<typeof stdioSpec>;
      // 只给 PATH、HOME、LANG 加这台自己的 env：模型 key 和渠道凭据不进 MCP 子进程。
      const env = Object.fromEntries(['PATH', 'HOME', 'LANG'].flatMap((k) => (o.env[k] ? [[k, o.env[k]]] : [])));
      client = await connect(new StdioClientTransport({ command: run.command, args: run.args, env: { ...env, ...run.env }, stderr: 'ignore' }));
    } else {
      // 先试 Streamable HTTP，不行退老的 SSE；都不行报前一个的原因。
      // 要授权就不退：再走一遍会生成新的 PKCE 和 state，把这一次的作废。
      const url = new URL(spec.url);
      const opts = { requestInit: { headers: spec.headers }, ...(spec.oauth && { authProvider: providerOf(server) }) };
      if (workspaceMcp(url)) {
        const stateless = new StatelessMcpClient(confirm);
        await stateless.connect(statelessTransport(url, opts), { timeout }).catch(async (e: unknown) => { await stateless.close(); throw e; });
        client = stateless;
      } else client = await connect(new StreamableHTTPClientTransport(url, opts)).catch((first: unknown) => {
        if (first instanceof UnauthorizedError) throw first;
        return connect(new SSEClientTransport(url, opts)).catch((second: unknown) => { throw second instanceof UnauthorizedError ? second : first; });
      });
    }
    const wrap = 'builtin' in spec && builtins.get(server)?.wrap;
    if (wrap) client = wrap(client);
    const listed = await client.listTools({}, { timeout }).catch(async (e: unknown) => { await client.close(); throw e; });
    return { client, tools: toolsOf(server, spec, listed) };
  };

  // 保留文件开头连续的注释（config.example 那段说明），其余重新写；先写临时文件再换名，写一半不留坏文件。
  const save = () => {
    const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n') : [];
    const end = lines.findIndex((l) => !/^\s*(#.*)?$/.test(l));
    const header = (end < 0 ? lines : lines.slice(0, end)).join('\n').trimEnd();
    const servers = Object.fromEntries([...live].map(([name, { spec }]) => [name, Object.fromEntries(Object.entries(spec)
      .filter(([, v]) => v !== undefined && !(Array.isArray(v) && !v.length) && !(typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length)))]));
    writeFileSync(`${path}.tmp`, `${header ? `${header}\n\n` : ''}${dump({ servers }, { lineWidth: -1 })}`);
    renameSync(`${path}.tmp`, path);
  };

  const failed = (server: string, e: unknown) => {
    const why = reason(e);
    o.log({ type: 'mcp_server_failed', server, reason: why });
    return why;
  };

  const shut = async (s: Live) => {
    const client = s.client;
    for (const [name, current] of live) if (current === s) {
      pages.delete(name); snapshots.delete(name); landed.delete(name); delete s.tabs; delete s.shot; s.revision = randomUUID();
    }
    clearTimeout(s.retry);
    s.client = undefined; s.tools = []; delete s.why;
    await client?.close();
  };

  const reviving = new Map<string, Promise<void>>();
  let closing = false;
  // 走网页授权的没令牌就不去敲门，令牌续不上也一样：标 auth，等主人点「重新连接」。
  const reopen = async (server: string, s: Live, timeout: number, tries = 0) => {
    delete s.why; clearTimeout(s.retry);
    try {
      if (oauthOf(s.spec) && !(await providerOf(server).tokens())) { s.state = 'auth'; return undefined; }
      Object.assign(s, { state: 'on', ...(await open(server, s.spec, timeout)) });
      return undefined;
    } catch (e) {
      if (e instanceof UnauthorizedError) { s.state = 'auth'; return undefined; }
      s.state = 'failed';
      if (worthRetry(e) && !closing) s.retry = setTimeout(() => { void again(server, s, tries + 1); }, (RETRY_MIN[tries] ?? 30) * 60_000).unref();
      return s.why = failed(server, e);
    }
  };

  // 没连上的过一会儿自己再连。和断线重连共用 reviving：主人这时点「重新连接」要等它，不会连出两份。
  const again = async (server: string, s: Live, tries: number) => {
    const task = reopen(server, s, STARTUP_MS, tries).then(() => {
      if (s.state === 'on') o.log({ type: 'mcp_server_reconnected', server, state: s.state });
      if (s.state !== 'failed') o.changed?.();
    }).finally(() => reviving.delete(server));
    reviving.set(server, task);
    await task;
  };

  // 关掉断了的客户端、重新连、重列工具。几个调用一起撞上断线只重连一回：后到的等着，或者看见已经换了新客户端就直接用。
  const revive = async (server: string, s: Live, dead: ToolClient) => {
    if (s.client === dead && !reviving.has(server)) {
      reviving.set(server, (async () => {
        await shut(s);
        await reopen(server, s, STARTUP_MS);
        o.log({ type: 'mcp_server_reconnected', server, state: s.state });
        o.changed?.();
      })().finally(() => reviving.delete(server)));
    }
    await reviving.get(server);
  };

  // 整组授权：令牌只在内存里的临时 provider 上换，换到后抄给每家自己的那条钥匙串。
  const authorizeGroup = async (group: string, client?: { client_id: string; client_secret?: string }) => {
    const list = members(group);
    const memory = new Map<string, string>();
    const provider = mcpOAuth(`mcp-${group}`, { get: async (a) => memory.get(a), set: async (a, t) => { memory.set(a, t); }, delete: async (a) => { memory.delete(a); } }, o.callbackUrl);
    // 这枚令牌要给几台服务用，不绑在哪一台上。
    provider.validateResourceURL = async () => undefined;
    try {
      const info = client ?? await providerOf(peerOf(group) as string).clientInformation();
      if (info) await provider.saveClientInformation(info);
      const scopes = await Promise.all(list.map(async (e) => (e.client?.scope ?? (await discoverOAuthProtectedResourceMetadata(e.url, undefined, reach)).scopes_supported?.join(' ') ?? '').split(' ').filter(Boolean)));
      await auth(provider, { serverUrl: (list[0] as OAuthEntry).url, scope: [...new Set(scopes.flat())].join(' ') });
      const url = provider.redirect as URL;
      for (const [k, v] of Object.entries(list[0]?.client?.params ?? {})) url.searchParams.set(k, v);
      pending.set(url.searchParams.get('state') as string, { name: group, provider, at: Date.now(), members: list.map((e, i) => ({
        id: e.id, spec: (live.get(e.id)?.spec ?? { url: e.url, headers: {}, oauth: true, ask: [] }) as RemoteServer, scopes: scopes[i] as string[] })) });
      return { url: url.href };
    } catch (e) {
      const why = failed(group, e);
      missed.set(group, why);
      return { why };
    }
  };

  // 令牌没带 scope 是全给了；带了就看每家要的权限有没有给到一个。
  const finishGroup = async (p: { provider: McpOAuth; members: Member[] }, code: string) => {
    await auth(p.provider, { serverUrl: (p.members[0] as Member).spec.url, authorizationCode: code });
    const tokens = await p.provider.tokens() as OAuthTokens;
    const info = await p.provider.clientInformation();
    const granted = tokens.scope?.split(' ');
    const got = p.members.filter((m) => !granted || m.scopes.some((s) => granted.includes(s)));
    if (!got.length) return '没有授权';
    const opened = await Promise.allSettled(got.map(async (m) => {
      const provider = providerOf(m.id);
      if (info) await provider.saveClientInformation(info);
      await provider.saveTokens(tokens);
      await put(m.id, m.spec, await open(m.id, m.spec, INTERACTIVE_MS));
    }));
    const bad = opened.findIndex((r) => r.status === 'rejected');
    return bad < 0 ? undefined : failed((got[bad] as Member).id, (opened[bad] as PromiseRejectedResult).reason);
  };

  // 授权连上的放进已连接：已有的换掉旧 client，打开开关。
  const put = async (server: string, spec: RemoteServer, opened: Awaited<ReturnType<typeof open>>) => {
    clearTimeout(live.get(server)?.retry);
    await live.get(server)?.client?.close();
    delete spec.off;
    live.set(server, { spec, state: 'on', ...opened });
    save();
  };

  // 只接受最新快照的页面引用。
  const staleTarget = (server: string, tool: string, args: unknown) => {
    if (!['browser_click', 'browser_type', 'browser_hover', 'browser_select_option'].includes(tool)) return false;
    const a = args as { target?: unknown; ref?: unknown } | undefined;
    const ref = a?.target ?? a?.ref;
    if (typeof ref !== 'string' || !/^(f\d+)?e\d+$/.test(ref)) return !!guardOf(server);
    return !snapshots.get(server)?.includes(`[ref=${ref}]`);
  };
  // 工人审批会序列化 args。只带观察摘要，不把焦点内容写入卡片。
  const binding = (server: string, tool: string, at: ReturnType<Guard> | undefined, input: unknown) => {
    const s = live.get(server);
    if (!s || !('builtin' in s.spec)) return;
    if (tool === 'browser_close') return;
    s.revision ??= randomUUID();
    const params = { ...(input as object) } as Record<string, unknown>;
    delete params._yuanBinding;
    return createHash('sha256').update(JSON.stringify([s.revision, tool, params, at, pages.get(server), s.spec.ask.includes(tool)])).digest('hex');
  };
  // 批准卡上给主人看的那张图：模型就是照它点的；点坐标时标出要点哪里（占宽高的百分比）。
  const shotOf = (server: string, args: Record<string, unknown>) => {
    const shot = live.get(server)?.shot;
    if (!shot || shot.app !== args.app) return;
    const [w, h] = shot.size.split('x').map(Number) as [number, number];
    return { data: shot.data, ...(typeof args.x === 'number' && typeof args.y === 'number' && { x: args.x / w * 100, y: args.y / h * 100 }) };
  };
  const hub: McpHub = {
    ready: Promise.resolve(),
    // 自带的浏览器、电脑操控是元和每个专岗都有的手，不归哪个岗。
    tools: (env) => [...live].filter(([server, s]) => 'builtin' in s.spec || (env.mcp?.(server) ?? true)).flatMap(([server, s]) => s.tools.map(({ info }): YuanTool => ({
      name: `mcp__${server}__${info.name}`, label: `${server}.${info.name}`, description: info.description,
      parameters: (mayGate(info) ? { ...info.inputSchema, properties: { ...(info.inputSchema as { properties?: object }).properties, asked: ASKED } } : info.inputSchema) as never,
      execute: async (_id, params) => {
        // 停了的一轮晚到的调用不能再占上：它已经放过一次，没人会再替它放。
        if (env.turn.signal.aborted) return say('已停止，未投递这一步');
        const { busy, note } = hub.hold(server, { id: env.turn.turnId, ...env.turn.who });
        if (busy) return say(busy);
        const head = note ? `${note}\n` : '';
        // asked 是给元填主人原话的，不转给外部服务。
        const { asked, ...args } = (params ?? {}) as Record<string, unknown>;
        // 「先问我」的（往外发、花钱的，和主人点名的）元自己调也要先出卡，批了才执行。
        // 主人这次亲口说了要发就算点头，和命令行对齐；花钱不认原话，每次出卡。
        // 主人在设置里点名要问的地方不认原话：那是他要亲自看一眼。
        const shown = JSON.stringify(args);
        const gate = hub.gate(server, info.name, args);
        if (gate?.block) return say(`${head}没有执行 ${server}.${info.name}：${gate.block}。照实告诉主人这一步没做。`);
        const said = !gate?.forced && gate?.floor === 'external_send' && typeof asked === 'string' && env.ownerAsked?.(asked) === true;
        let always: Always | undefined;
        if (gate?.enter || (gate?.floor && !said)) {
          const d = await o.approve({ brain: env.config.agent.name, channel: env.turn.via, turnId: env.turn.turnId, tool: `mcp__${server}__${info.name}`,
            detail: gate.say ?? (gate.enter ? `${gate.enter}：${shown}` : shown), shot: shotOf(server, args), always: gate.always?.label }, env.turn.signal);
          if (!d.allow) return say(`没有执行 ${server}.${info.name}：${d.reason} 照实告诉主人这一步没做。`);
          if (d.always) always = gate.always;
        }
        if (env.turn?.signal?.aborted) return say('已停止，未投递这一步');
        // 做完这一步才记：先记的话门的样子变了，批过的这一步会被当成「目标变了」。
        const r = await hub.call(server, info.name, args, env.turn?.signal, env.turn?.turnId).finally(() => always?.save());
        let uncertain = false;
        if (server === 'computer' && r.isError) {
          try { uncertain = ['partial', 'unknown'].includes(JSON.parse(r.text)?.status); }
          catch { /* 纯文本拒绝原因按原样展示。 */ }
        }
        const text = head + dataBlock(`mcp:${server}`, uncertain ? `动作可能已经生效，先观察结果，禁止整步重放。${r.text}`
          : r.isError ? `调用失败：${r.text}` : r.text);
        // 截图要让元看得见：图片原样跟在文字后面。
        return { content: [{ type: 'text' as const, text }, ...(r.images ?? []).map((i) => ({ type: 'image' as const, ...i }))], details: { text } };
      },
    }))),
    catalog: () => [...live].filter(([server, s]) => !('builtin' in s.spec && builtins.get(server)?.own)).flatMap(([, s]) => s.tools.map((t) => t.info)),
    where: (server, tool, args) => guardOf(server)?.(tool, args, pages.get(server), snapshots.get(server), live.get(server)?.tabs)?.host,
    stage: (server, paths, ticketId) => builtins.get(server)?.stage?.(paths, ticketId) ?? paths,
    call: async (server, tool, args, signal, turn, bound) => {
      const s = live.get(server);
      if (!s?.client || !s.tools.some((t) => t.info.name === tool)) return { text: '没有这个外部工具', isError: true, unsent: true };
      const guard = guardOf(server);
      const browser = guard && builtins.get(server)?.page;
      const _meta = turn === undefined ? undefined : { turn };
      const computer = guard && server === 'computer';
      const input = { ...(args as Record<string, unknown>) };
      const _yuanBinding = guard ? input._yuanBinding : undefined;
      if (guard) delete input._yuanBinding;
      const at = guard?.(tool, input, pages.get(server), snapshots.get(server), s.tabs);
      let sent = false;
      const stop = (text: string): ToolOutcome => {
        snapshots.delete(server);
        delete s.shot;
        return { text: computer ? JSON.stringify({ status: 'blocked', reason: text, retry: false }) : text, isError: true, ...(!sent && { unsent: true }) };
      };
      // 登录窗口先持锁，再由设置接口释放资料夹。模型入口在 gate 已拦。
      if (at?.block && !(browser && tool === 'browser_close')) return stop(at.block);
      if (guard && builtins.get(server)?.still?.has(tool)) {
        const r = await s.client.callTool({ name: tool, arguments: input, ...(_meta && { _meta }) });
        return { text: (r.content as { text?: string }[]).map((c) => c.text ?? '').join('\n'), isError: r.isError === true };
      }
      const expected = binding(server, tool, at, input);
      if (signal?.aborted) return stop('已停止，未投递这一步');
      if (computer && tool === 'click' && (!s.shot || s.shot.id !== input.shot)) return stop('截图过期，先 screenshot');
      if (browser && ['browser_click', 'browser_type', 'browser_handle_dialog', 'browser_file_upload', 'browser_press_key'].includes(tool)
        && !_yuanBinding) return stop('缺少目标绑定，请重新观察');
      if (staleTarget(server, tool, input)) return stop('页面引用已过期，先 browser_snapshot');
      if (computer && input.ref && !snapshots.get(server)?.includes(`[ref=${String(input.ref)}]`)) return stop('这份引用过期了，先 ui_tree');
      if ((_yuanBinding !== undefined || at?.target) && expected !== _yuanBinding) return stop('目标变了，停止操作');
      if (guard && s.busy) return stop('上一操作尚未结束，请重新观察');
      if (at?.target) Object.assign(input, { target: at.target, fingerprint: at.fingerprint });
      if (guard) { delete s.shot; s.busy = true; s.revision = randomUUID(); }
      snapshots.delete(server);
      try {
        if (browser && tool === 'browser_tabs' && input.action === 'select') {
          const index = Number(input.index);
          const forced = s.spec.ask.includes(tool);
          const list = await s.client.callTool({ name: tool, arguments: { action: 'list' } });
          const current = tabUrls((list.content as { text?: string }[])[0]?.text ?? '');
          const checked = guard(tool, input, pages.get(server), undefined, current);
          if (list.isError || !current.has(index) || current.get(index) !== s.tabs?.get(index)
            || checked?.block || checked?.key !== at?.key || checked?.ask !== at?.ask
            || s.spec.ask.includes(tool) !== forced) {
            delete s.tabs;
            return stop('标签页变了，请重新列出标签页');
          }
        }
        delete s.tabs;
        if (signal?.aborted) return stop('已停止，未投递这一步');
        const previous = pages.get(server);
        const framed = browser && String(input.target ?? input.ref ?? '').startsWith('f') ? String(input.target ?? input.ref) : undefined;
        if (framed) {
          // 嵌在页面里的框架是另一个网站：问浏览器它自己的地址，按那个网站的档判，不能跟着外面那页放行。
          const own = await s.client.callTool({ name: 'browser_evaluate', arguments: { element: '框架', target: framed, function: '(el) => el.ownerDocument.location.href' }, ...(_meta && { _meta }) });
          const href = /^### Result\n"([^"\n]*)"/m.exec((own.content as { text?: string }[])[0]?.text ?? '')?.[1];
          // about:srcdoc、about:blank 是外面那页自己写的内容。
          if (own.isError || !href) return stop('认不出这个框架是哪个网站的');
          const inner = guard?.('browser_snapshot', {}, href.startsWith('about:') ? previous : href, undefined);
          if (inner?.block) return stop(inner.block);
          if (bound?.within && !bound.within(inner?.host)) return stop(`这个框架是 ${inner?.host ?? '别处'} 的，不在主人给这一单放开的网站里`);
          if (inner?.ask && inner.key !== at?.key) return stop(`${inner.ask}。它嵌在别的页面里，要主人在设置里改成直接用才能点`);
          if (signal?.aborted) return stop('已停止，未投递这一步');
        }
        // 投递后即使超时或断连，也不能按上一次地址授权下一步。
        const approvedSite = landed.get(server);
        if (browser) { pages.delete(server); landed.delete(server); }
        const needsAuth = async () => {
          await shut(s); s.state = 'auth';
          o.log({ type: 'mcp_server_needs_auth', server }); o.changed?.();
          return { text: '这台连接器要重新连接', isError: true, unsent: true as const };
        };
        if (browser) delete input.effect;
        if (tool === 'browser_file_upload' && bound?.files.length) input.paths = bound.files;
        const send = (client: ToolClient) => client.callTool({ name: tool, arguments: input, ...(_meta && { _meta }) }) as Promise<CallToolResult>;
        const client = s.client;
        sent = true;
        const r = await send(client).catch(async (e: unknown) => {
          if (e instanceof UnauthorizedError) return needsAuth();
          // 自带的电脑和浏览器不在这里重连：断线后页面和焦点都变了，要重新观察。
          const how = guard ? undefined : lost(e);
          if (!how) throw e;
          const again = how === 'unsent' || s.tools.some((t) => t.info.name === tool && t.readOnly && !t.info.gate);
          o.log({ type: 'mcp_server_lost', server, reason: reason(e) });
          await revive(server, s, client);
          if (s.state === 'auth') return { text: '这台连接器要重新连接', isError: true };
          if (!s.client) return { text: `这台连接器断了，重连没连上：${s.why ?? ''}`, isError: true };
          if (!again) return { text: '调用当中连接断了，已经重新连上。这一步可能已经做了，先查清楚，别直接重做', isError: true };
          if (!s.tools.some((t) => t.info.name === tool)) return { text: '重连以后没有这个外部工具了', isError: true };
          return send(s.client).catch((second: unknown) => { if (second instanceof UnauthorizedError) return needsAuth(); throw second; });
        });
        if (!('content' in r)) return r as ToolOutcome;
        const withheld = r._meta && guard && builtins.get(server)?.seen?.(input, r._meta as { window: number; page: string });
        if (withheld) return stop(withheld);
        const content = r.content as Part[];
        let text = inlineSnapshot(content.flatMap(partText).join('\n'));
        // 有的服务只在 structuredContent 里给结果，content 空着或只有图。
        if (!text.trim() && r.structuredContent) text = JSON.stringify(r.structuredContent, null, 2);
        if (signal?.aborted) return { text: '已投递，结果未知，禁止重放', isError: true };
        if (browser && r.isError) o.log({ type: 'mcp_browser_failed', server, tool, reason: text.slice(0, 300) });
        // 下面两种是 Playwright 当场退回，页面没动过。
        if (browser && r.isError && text.includes(`Tool "${tool}" does not handle the modal state`)) {
          sent = false; if (previous) pages.set(server, previous);
          return stop(`这一步没做，页面上有个框挡着：${text.split('### Modal state')[1]?.split('###')[0]?.trim() ?? ''}\n文件选择框就不带 paths 调一次 browser_file_upload 关掉`);
        }
        if (browser && r.isError && text.includes('The tool "browser_file_upload" can only be used when there is related modal state')) {
          sent = false;
          return stop('网页上没有打开的文件选择框，什么都没传。先点开上传按钮，再调一次');
        }
        // 自己包的那层说清楚了为什么没做，照原话给；网页那边的报错可能带着不许看的内容。
        if (browser && r.isError) return stop(r._meta?.refused ? text : '浏览器操作失败，当前页面未确认，请重新列出标签页');
        if (s.client && r.isError !== true) {
          const image = computer && content.find((c) => c.type === 'image');
          if (image) s.shot = { app: String(input.app), id: JSON.parse(text).shot, size: JSON.parse(text).size, data: image.data as string };
          if (browser && tool === 'browser_tabs') s.tabs = tabUrls(text);
          const pageOf = (s: string) => /^- Page URL: (.+)$/m.exec(s)?.[1] ?? (browser && /^- \d+: \(current\) \[.*?\]\(([^\s]+)\)$/m.exec(s)?.[1]);
          let page = pageOf(text);
          // 填字、按键这些 Playwright 只回一句做了什么，不说落在哪页：补读一次，顺带把新界面给模型；截图只补地址。
          if (!page && browser && tool !== 'browser_close') {
            const now = await s.client.callTool({ name: 'browser_snapshot', arguments: {}, ...(_meta && { _meta }) });
            const seen = inlineSnapshot((now.content as { text?: string }[]).map((c) => c.text ?? '').join('\n'));
            page = now.isError ? undefined : pageOf(seen);
            if (!page) return stop('无法确认落点，请重新列出标签页');
            if (tool !== 'browser_take_screenshot') text = `${text}\n${seen}`;
          }
          if (page) {
            pages.set(server, page);
            if (bound?.within && !bound.within(URL.parse(page)?.hostname)) return stop(`页面跳到了 ${URL.parse(page)?.hostname ?? '别处'}，不在主人给这一单放开的网站里，内容已扣留`);
            const check = browser && page !== 'about:blank' && guard('browser_snapshot', {}, page, undefined);
            if (check && check.block) return stop(check.block);
            if (check && check.ask) {
              if (!(at?.ask && check.key === at.key) && check.key !== approvedSite)
                return stop(check.ask + '，页面内容已扣留，先申请读取');
              if (!bound?.within) landed.set(server, check.key);
            }
          }
          if (text.includes('[ref=') || text.includes('### Modal state')) snapshots.set(server, text);
        }
        if (computer && at && r.isError !== true) {
          if (at.always) opened.add(at.key);
          if (at.ask) landed.set(server, at.key);
          else landed.delete(server);
        }
        const images = content.flatMap((c) => (c.type === 'image' ? [{ data: c.data as string, mimeType: c.mimeType as string }] : []));
        return { text, isError: r.isError === true, ...(images.length && { images }) };
      } finally { if (guard) s.busy = false; }
    },
    hold: (server, who) => {
      const builtin = builtins.get(server);
      if (!builtin?.solo) return {};
      const last = held.get(server);
      if (last && last.id !== who.id && !last.free && !(last.idle && Date.now() - last.at > IDLE_MS)) return { busy: `「${last.name}」正在用${builtin.label}，等它做完再来` };
      held.set(server, { ...who, at: Date.now() });
      if (!last || last.of === who.of) return {};
      // 换了一件活：手上那份页面引用是上一件的，不能照着点。
      snapshots.delete(server);
      return { note: `上一个用${builtin.label}的是「${last.name}」，界面停在它那里，先看清是不是你要的再动。` };
    },
    release: (id) => { for (const h of held.values()) if (h.id === id) h.free = true; },
    gate: (server, tool, args) => {
      const info = live.get(server)?.tools.find((t) => t.info.name === tool)?.info;
      if (!info) return null;
      // 截图过期的点击批了也点不成，别让主人白批一次。
      if (server === 'computer' && guardOf(server) && tool === 'click' && (args as { shot?: string }).shot !== live.get(server)?.shot?.id) return { block: '截图过期，先 screenshot' };
      const at = guardOf(server)?.(tool, args, pages.get(server), snapshots.get(server), live.get(server)?.tabs);
      const id = guardOf(server) && binding(server, tool, at, args);
      if (id && args && typeof args === 'object') Object.assign(args, { _yuanBinding: id });
      // 只是参数没写全：界面没动过，补上就能接着用这份快照。
      if (at?.block && at.again) return { block: at.block };
      if (at?.block) {
        snapshots.delete(server);
        const s = live.get(server);
        if (s) delete s.shot;
        return { block: at.block };
      }
      if (staleTarget(server, tool, args)) return { block: '页面引用缺失或过期，先 browser_snapshot' };
      const byText = gateOfCall(info, args, snapshots.get(server));
      // 电脑操控的 effect 在它自己的 guard 里判过了。
      const browser = guardOf(server) !== undefined && builtins.get(server)?.page;
      const effect = browser ? (args as { effect?: Effect }).effect : undefined;
      // 元说一声「都不会」就能放行的，没说就退回去让它补，不拿这个去问主人。
      if (browser && byText && !effect && !gateOfCall(info, { ...(args as object), effect: 'none' }, snapshots.get(server))) return { block: '没写 effect，补上再调' };
      const declared = effect === 'unsure' ? 'external_send' : DECLARED[effect ?? 'none'] ?? at?.floor;
      const floor = declared === 'spend' ? 'spend' : byText ?? declared;
      const enter = at?.ask !== undefined && at.key !== landed.get(server) && !(at.always && opened.has(at.key)) ? at.ask : undefined;
      const card = enter && builtins.get(server)?.card;
      const forced = at?.forced || effect === 'unsure' || live.get(server)?.spec.ask.includes(tool);
      return floor || enter ? { ...(at?.say && { say: at.say() }), ...(forced && { forced: true }), ...(floor && { floor }), ...(enter && { enter, ...(at?.always && { always: at.always }) }), ...(card && { card }) } : null;
    },
    // 还在连的也等它有结果再关，不然连上之后没人关。
    close: async () => {
      closing = true; await hub.ready; await Promise.all(reviving.values());
      for (const s of live.values()) clearTimeout(s.retry);
      await Promise.all([...live.values()].map((s) => s.client?.close()));
    },
    servers: () => [...live].map(([name, s]) => ({ name, ...('builtin' in s.spec && { label: (builtins.get(name) as Builtin).label }),
      spec: s.spec, state: s.state, ...(s.why && { why: s.why }), tools: s.tools })),
    add: async (specs) => {
      const opened = await Promise.allSettled(specs.map(([server, spec]) => open(server, spec, INTERACTIVE_MS)));
      const bad = opened.findIndex((r) => r.status === 'rejected');
      if (bad >= 0) {
        await Promise.all(opened.map((r) => (r.status === 'fulfilled' ? r.value.client.close() : undefined)));
        const name = specs[bad]?.[0] ?? '';
        return { name, why: failed(name, (opened[bad] as PromiseRejectedResult).reason) };
      }
      opened.forEach((r, i) => {
        const [server, spec] = specs[i] as [string, PastedSpec];
        const { client, tools } = (r as PromiseFulfilledResult<Awaited<ReturnType<typeof open>>>).value;
        live.set(server, { spec: { ...spec, ask: [] }, state: 'on', client, tools });
      });
      save();
      return undefined;
    },
    // 改开关前等启动那一批：不然刚关掉的又被后到的那次连接打开。
    connect: async (server) => {
      await hub.ready; await reviving.get(server);
      const s = live.get(server) as Live;
      if (s.state === 'on') return undefined;
      delete s.spec.off;
      const why = await reopen(server, s, INTERACTIVE_MS);
      save();
      return why;
    },
    disconnect: async (server) => {
      await hub.ready; await reviving.get(server);
      const s = live.get(server) as Live;
      await shut(s);
      s.state = 'off'; s.spec.off = true;
      // 下次连上是一台干净的浏览器，之前在哪一页、进过哪个站、归谁用都不算了。
      pages.delete(server); landed.delete(server); held.delete(server);
      save();
    },
    remove: async (server) => {
      await hub.ready; await reviving.get(server);
      const s = live.get(server) as Live;
      await shut(s);
      live.delete(server);
      save();
      // 断开只是暂停，移除才把令牌和注册信息一起删。
      if (oauthOf(s.spec)) { await secrets.delete(`mcp-${server}`); providers.delete(server); }
      missed.delete(server);
      for (const [state, p] of pending) if (p.name === server) pending.delete(state);
    },
    setAsk: (server, tool, ask) => {
      const s = live.get(server) as Live;
      s.spec.ask = ask ? [...new Set([...s.spec.ask, tool])] : s.spec.ask.filter((t) => t !== tool);
      // 就地改目录里那一项：工人这一轮已经拿到的引用也跟着变，下一次调用就按新的判。
      for (const t of s.tools) if (t.info.name === tool) t.info.gate = gateOf({ name: tool, readOnly: t.readOnly, forced: ask });
      save();
    },
    directory: () => {
      const rows: CatalogRow[] = [];
      for (const entry of catalog) {
        const group = 'url' in entry ? entry.client?.group : undefined;
        if (group && rows.some((r) => r.id === group.id)) continue;
        const id = group?.id ?? entry.id;
        const why = missed.get(id);
        rows.push({ id, name: group?.name ?? entry.name, entries: group ? members(group.id) : [entry],
          pending: [...pending.values()].some((p) => p.name === id && fresh(p)), ready: group !== undefined && peerOf(group.id) !== undefined, ...(why && { why }) });
      }
      return rows;
    },
    callbackUrl: o.callbackUrl,
    authorize: async (id, client) => {
      const group = groupOf(id);
      for (const [state, p] of pending) if (p.name === (group ?? id) || !fresh(p)) pending.delete(state);
      missed.delete(group ?? id);
      if (group) return authorizeGroup(group, client);
      const s = live.get(id);
      if (s && !oauthOf(s.spec)) return { why: '已经有一台同名的连接器' };
      const spec = (s?.spec ?? { url: (catalog.find((e) => e.id === id) as OAuthEntry).url, headers: {}, oauth: true, ask: [] }) as RemoteServer;
      const provider = providerOf(id);
      delete provider.redirect;
      const own = clientOf(id);
      if (client) await provider.saveClientInformation(client);
      const wait = (url: URL) => {
        for (const [k, v] of Object.entries(own?.params ?? {})) url.searchParams.set(k, v);
        pending.set(url.searchParams.get('state') as string, { name: id, spec, provider, at: Date.now() });
        return { url: url.href };
      };
      try {
        // 自备客户端的服务不带凭据可能也连得上，手里的令牌是好是坏连一下看不出来：一律清掉令牌重新要授权，和撞到 401 走同一条路。
        if (own) {
          await provider.invalidateCredentials('tokens');
          if (await auth(provider, { serverUrl: spec.url, ...(own.scope && { scope: own.scope }) }) === 'REDIRECT') throw new UnauthorizedError();
        }
        await put(id, spec, await open(id, spec, INTERACTIVE_MS));
        return {};
      } catch (e) {
        const url = provider.redirect as URL | undefined;
        if (e instanceof UnauthorizedError && url) return wait(url);
        const why = failed(id, e);
        missed.set(id, why);
        return { why };
      }
    },
    finish: async (state, { code, error }) => {
      const p = pending.get(state);
      pending.delete(state);
      if (!p || !fresh(p)) return { name: '', why: '授权已过期，请回到元重新连接' };
      const name = labelOf(p.name);
      let why: string | undefined;
      if (error !== undefined || !code) why = error === 'access_denied' ? '没有授权' : (error ?? '').slice(0, 160);
      else {
        try {
          if ('members' in p) why = await finishGroup(p, code);
          else {
            await auth(p.provider, { serverUrl: p.spec.url, authorizationCode: code });
            await put(p.name, p.spec, await open(p.name, p.spec, INTERACTIVE_MS));
          }
        } catch (e) { why = failed(p.name, e); }
        if (why === undefined) return { name };
      }
      missed.set(p.name, why);
      return { name, why };
    },
  };

  let servers: Record<string, ServerSpec> = {};
  if (existsSync(path)) {
    let raw: unknown;
    const text = readFileSync(path, 'utf8');
    // init 拷来的模板只有注释，js-yaml 读它会报「没有文档」：当没有服务，不然自带的也起不来。
    const blank = text.split('\n').every((l) => /^\s*(#.*)?$/.test(l));
    // 只记原因和行号：js-yaml 的报错带原文片段，里面可能有令牌。
    try { raw = blank ? {} : load(text) ?? {}; } catch (e) { o.log({ type: 'mcp_config_invalid', reason: (e as { reason?: string }).reason, line: (e as { mark?: { line: number } }).mark?.line }); return hub; }
    const parsed = file.safeParse(raw);
    if (!parsed.success) { o.log({ type: 'mcp_config_invalid', reason: parsed.error.message }); return hub; }
    servers = parsed.data.servers;
  }
  // 自带的文件里没提就按它自己的默认（多半是开），不为此写文件；主人贴过同名的就用主人的。
  for (const b of builtins.values()) servers[b.name] ??= { builtin: true, ask: [], ...(b.off && { off: true as const }) };
  for (const [server, spec] of Object.entries(servers)) {
    // 文件里记着自带的、这次却没给（测试、假核）：不起。
    if ('builtin' in spec && !builtins.has(server)) continue;
    live.set(server, { spec, state: spec.off ? 'off' : 'connecting', tools: [] });
  }
  hub.ready = Promise.all([...live].filter(([, s]) => !s.spec.off).map(([server, s]) => reopen(server, s, STARTUP_MS))).then(() => undefined);
  return hub;
}
