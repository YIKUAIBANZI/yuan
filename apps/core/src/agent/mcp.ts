// 外部工具（MCP 服务）的总口：mcp.yaml 是唯一的账，看板上的增、删、断、连、改每个工具的档都写回它，运行中当场生效。
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { browserTools, FRONT_UPLOADS, googleRefused, tabUrls } from './mcp-browser.ts';
import { computerTools } from './mcp-computer.ts';
import { saveResult } from './clip.ts';
import { hasPage, pageView } from './page-view.ts';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { platform } from '../platform/index.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { auth, discoverOAuthProtectedResourceMetadata, UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { InvalidClientError, OAuthError, UnauthorizedClientError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { ElicitRequestSchema, ErrorCode, McpError, ToolListChangedNotificationSchema, type CallToolResult, type ElicitRequestFormParams, type ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import { dump, load } from 'js-yaml';
import { z } from 'zod';
import type { McpToolMode } from '@yuan/shared';
import { keychainBlob, type BlobStore } from '../secrets.ts';
import { agentDirs, findIn } from './brain/catalog.ts';
import type { ToolOutcome } from './brain/tool-port.ts';
import type { Approver } from './brain/types.ts';
import { uploadFiles } from '../workers/access.ts';
import { dataBlock, say } from './data.ts';
import { CHOOSE, GOOGLE_REFUSED, ROUTE, UPLOAD } from './device-notes.ts';
import { readClient, watchDownloads, type OwnClient } from './google-client.ts';
import { CATALOG, entryIn, isEntry, seat, seatOf, type CatalogEntry, type OAuthEntry } from './mcp-catalog.ts';
import { DECLARED, EFFECT_ABOUT, EFFECTS, gateOf, gateOfCall, mayGate, pushesCode, type Effect, type GateCategory } from './mcp-gate.ts';
import { mcpOAuth, type McpOAuth } from './mcp-oauth.ts';
import { StatelessMcpClient, statelessTransport, workspaceMcp, type Call } from './mcp-stateless.ts';
import type { ToolFactory, YuanTool } from './types.ts';

// ask：主人点名「这几个工具每次都要我批」，补 mcp-gate 词表漏掉的。block：主人禁用的工具，元和工人都看不见。
// off：主人暂停了，启动时不连。title：自己加的那台给人看的名字；目录里有的、自带的不写。
// account：登录的是哪个邮箱；问不到的没有。
const common = { ask: z.array(z.string()).default([]), block: z.array(z.string()).default([]), off: z.literal(true).optional(), title: z.string().optional(), account: z.string().optional() };
export const stdioSpec = z.object({ command: z.string().min(1), args: z.array(z.string()).default([]), env: z.record(z.string(), z.string()).default({}) });
// oauth：走网页授权；令牌和注册信息在钥匙串 mcp-<服务名> 里，不进这个文件。login：每次连接时现要本机 gh 的令牌，也不进这个文件。
export const remoteSpec = z.object({ url: z.url({ protocol: /^https?$/ }), headers: z.record(z.string(), z.string()).default({}), oauth: z.literal(true).optional(), login: z.literal('gh').optional() });
// builtin：core 自带的那台，文件里只记开关和 ask；命令行随安装位置变，每次启动由 core 给。
const builtinSpec = z.object({ builtin: z.literal(true) });
const serverSpec = z.union([stdioSpec.extend(common), remoteSpec.extend(common), builtinSpec.extend(common)]);
const file = z.object({ servers: z.record(z.string(), serverSpec).default({}) });
export type ServerSpec = z.infer<typeof serverSpec>;
export type PastedSpec = z.infer<typeof stdioSpec> | z.infer<typeof remoteSpec>;
type RemoteServer = Extract<ServerSpec, { url: string }>;
type By = { client?: OwnClient; app?: true };
type Still = () => boolean;
/** 谁在用：id 是占到什么时候放（一轮，或一张工人的票）；of 认是不是同一件活；idle：不等它说完，闲一阵就放。 */
export type Holder = { id: string; of: string; name: string; idle?: true };
/** 自带的那台给这次调用落在哪（key：网站、应用；forced：主人事先说过也要问；say：卡上怎么说这一步），和主人给那里定的档：block 不执行、回这句；ask 进门时问这句。null 是不落在哪（离开、关掉），照常走。
 *  host：网页的主机名，key 可能是盖住好几个子域的规则。floor：这台自己看出这次是往外发、花钱（比如点的那个按钮写着「发送」）。page：这台最近一次回报的当前页。also：这一步还动到另一处（拖到别的应用），它的档也要过。 */
export type Guard = (tool: string, args: unknown, page: string | undefined, snapshot: string | undefined, tabs?: Map<number, string>) => { key: string; host?: string; target?: string; fingerprint?: string; block?: string; again?: true; ask?: string; always?: Always; also?: { key: string; ask?: string; always?: Always }; floor?: GateCategory; forced?: true; say?: () => string } | null;
/** 进门卡上多给的那个钮：以后都不问。带这个的门批一次就一直开着（到 core 重启），中间去了别处回来也不重问。 */
export type Always = { label: string; save: () => void };
/** off：文件里没提时默认关（会动鼠标、要系统权限的）。prepare：每次起这台之前要做的事（现编助手），抛错就是连不上的原因。
 *  card：工人那张进门卡的分类，没有是 site。seen：调完看一眼停在哪（服务放在返回的 _meta 里），回一句话就是这次的内容不给。
 *  page：操作的是网页（快照、页面引用、按网站定档那一套）；still：里面不碰当前页的工具。own：只给元自己用，派活时看不见。
 *  solo：只有一份页面和界面记录，同一时间只给一件活用（主人的 Chrome 由 ChromeDesk 自己分）。
 *  about：工具说明后面再补的话，按工具名，每次列工具时现取。
 *  wrap：在这台的连接外面再包一层，添自己的工具。stage：把要上传的文件放到这台读得到的地方，回新路径。 */
/** approved：主人看过这一步、点了头：服务自己再要确认时照他的意思答「允许这一次」。
 *  files：主人点过头的上传文件，已经复制到这台读得到的地方，换掉参数里的原路径。
 *  within：这次调用是凭某张票的临时授权做的：落到授权以外的网站就不回内容，也不当成主人放开了那个网站。 */
export type Bound = { approved?: boolean; files?: string[]; within?: (host: string | undefined) => boolean };
export type Seen = { window: number; page: string; scale?: number; acted?: true; menu?: true };
export type Builtin = { page?: true; solo?: true; still?: Set<string>; own?: true; about?: () => Record<string, string>; wrap?: (client: ToolClient) => ToolClient; stage?: (paths: string[], ticketId: string) => string[]; name: string; label: string; command: string; args: string[]; guard?: Guard; off?: true; prepare?: () => Promise<void>; card?: string; seen?: (args: unknown, meta: Seen, text: string) => string | undefined };
/** 这次调用过哪道闸。block：主人不许，不执行；enter：进主人设了先问的地方，要问，card 是那张卡的分类；floor：往外发、花钱。都没有是 null。 */
export type Gate = { forced?: boolean; say?: string; block?: string; enter?: string; always?: Always; card?: string; floor?: GateCategory } | null;

/** account：同一家连着几个账号时，这是哪一个（「账号 a@b.c」）；只有一个的没有。 */
export type McpToolInfo = { server: string; name: string; description: string; inputSchema: object; gate: GateCategory | null; account?: string };
/** 总口手里的一个工具：off 是主人禁用的，只有设置页还看得见。 */
export type McpTool = { info: McpToolInfo; readOnly: boolean; title: string; off?: true };
/** 要加的一台；title 是主人给的名字。 */
export type NewServer = { name: string; spec: PastedSpec; title?: string };
/** 连一次的结果。url：要主人去这一页登录；why：没连上的原因，token 是缺的正是访问令牌；都没有就是连上了。 */
export type Joined = { url?: string; why?: string; token?: true };
/** 目录里的一行：单独一家，或同组的几家合成的一行（id、name 是组的）。pending：登录页开着；connecting：主人点的连接正在进行；why：上一次没连成的原因（已经加上的单独一家记在它自己那里）；
 *  file：在等主人把客户端文件下载下来；ready：客户端手上有了，不用再填（连过的存着，或主人给过、还没连上）；quick：本机命令行登录过这一家，不用填。
 *  accountOf：给这一行再登录一个账号的位置，entries 的 id 都带 -n；used：这个位置已经连着账号了。 */
export type CatalogRow = { accountOf?: string; used?: true; id: string; name: string; entries: CatalogEntry[]; pending: boolean; connecting: boolean; file: boolean; ready: boolean; quick: boolean; why?: string };
/** label：自带的那台给主人看的名字。pending：登录页开着，在等主人。denied：主人登录时少勾了权限、因此摘掉的工具有几个。another：再登录一个账号用的那一行的 id。 */
export type McpServerInfo = { denied?: number; another?: string; name: string; label?: string; spec: ServerSpec; state: 'on' | 'off' | 'failed' | 'auth' | 'connecting'; pending?: true; why?: string; tools: McpTool[] };
export type McpHub = {
  /** 启动时那一批都有了结果（连上或连不上）：真要调用、派活的等它。 */
  ready: Promise<void>;
  /** 启动时那一批的工具都列得出来了：上次列过的照单先用，不等连上；没列过的等它连完。元开口只等这个。 */
  toolsReady: Promise<void>;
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
  /** 每台各自成败，结果按给的顺序。连上的、等主人登录的都写进文件；没连上的不留。只加一台时才回登录页地址。app：从元.app 点的。 */
  add(servers: NewServer[], app?: true): Promise<Joined[]>;
  /** 填好的规格直接连：没有就加上；已有的先连上新的再换掉旧的，连不上旧的照旧。连接在进行中时，同样的规格并到那一次，不一样的顶掉它（connect 带新客户端同理）。 */
  use(server: string, spec: PastedSpec): Promise<Joined>;
  /** 已有的一台重连，发现要登录就去登录；或者目录里网页授权的一行去登录。id 是组就整组一起。client：主人自备的客户端。
   *  登录页还开着就回同一页；连着但少勾了权限的，再连就是重新授权。 */
  connect(id: string, by?: By): Promise<Joined>;
  /** 目录里要先去下载一个客户端文件的那一行。不给 text：开始等它出现在「下载」文件夹；给了是主人自己选的那个。
   *  读得出客户端就自己打开登录页。回没走到登录页的原因。 */
  file(id: string, by?: { text?: string; app?: true }): Promise<string | undefined>;
  /** 主人填的东西拼不成规格：原因记到那一行。 */
  miss(id: string, why: string): void;
  /** 不等了：正在连的作废，等文件的停下，登录页作废，主人给过的客户端忘掉。 */
  cancel(id: string): Promise<void>;
  disconnect(server: string): Promise<void>;
  remove(server: string): Promise<void>;
  /** 往外发、花钱的设成 direct 也照样要批：那道闸看工具名，不看这里。 */
  setMode(server: string, tools: string[], mode: McpToolMode): void;
  /** 目录全量，按行。 */
  directory(): CatalogRow[];
  /** 授权服务器跳回来的本机地址：自备客户端时主人要把它登记到客户端上。 */
  callbackUrl(): string;
  /** 授权页回调：name 是给回调页看的名字，id 是目录行或服务名；app：从元.app 点的。 */
  finish(state: string, result: { code?: string; error?: string; error_description?: string }): Promise<{ name: string; id: string; why?: string; app?: true }>;
};

const STARTUP_MS = 15_000;
// 看板上加的常是 npx -y 现装，第一次要下载。
const INTERACTIVE_MS = 60_000;
// 工人一跑可能半小时，用完浏览器也不会说一声：这么久没再动就当它用完了。
const IDLE_MS = 2 * 60_000;
// 自带的浏览器用的是 Playwright 现成的工具，参数里没有这一项，由 hub 加上、发出去之前拿掉。
const EFFECT = { type: 'string', enum: EFFECTS, description: EFFECT_ABOUT };
const EFFECT_TOOLS = new Set(['browser_click', 'browser_type', 'browser_press_key', 'browser_handle_dialog']);
// 只读页面的两件。它们能自己写文件，那样内容没过落点检查就落了盘，所以不给 filename。
const READS = new Set(['browser_snapshot', 'browser_find']);
// 同上，Playwright 自己的说明里没有的几句。
const LONG = '长页面只给开头，先用 browser_find 找到要的那几行。';
const FIND = '长页面先用它找，比读整页快；搜出来的编号可以直接点。';
const ABOUT: Record<string, Record<string, string>> = {
  browser: { browser_snapshot: LONG, browser_find: FIND, browser_navigate: ROUTE, browser_file_upload: UPLOAD + ROUTE },
  chrome: { browser_snapshot: LONG, browser_find: FIND, browser_file_upload: UPLOAD },
  profile: { browser_snapshot: LONG, browser_find: FIND, browser_file_upload: UPLOAD },
};
const ASKED = { type: 'string', description: '主人这次明说要发、要提交、要回复时他那句原话，一字不差；他没说就不填' };
// 授权页开着等主人点，过了这么久回调就不认了。
const PENDING_MS = 10 * 60_000;
// 问这枚令牌是哪个邮箱的：gmail.modify 就够，不用多要权限。
const GMAIL_PROFILE = 'https://gmail.googleapis.com/gmail/v1/users/me/profile';
const profile = z.object({ emailAddress: z.string() });
// Google 个人模式的客户端只有建它的那个账号能授权。多数时候它停在自己的报错页，不跳回来。
const MISMATCH = /client_user_mismatch/;
const OTHER_USER = '登录的账号和下载文件的账号不是同一个';
// 登录走到一半，主人断开、暂停或取消了：回调页上这么说，不算没连成。
const GONE = '连接已取消';

// 给主人看的连不上原因：不带参数、环境变量和请求头。
// SDK 找授权元数据时把连不上（TypeError）也说成「对方没实现」；换成别的错它就原样抛，主人看到的是真原因。
const reach: typeof fetch = (url, init) => fetch(url, init).catch((e: unknown) => {
  const cause = (e as { cause?: { code?: string; message?: string } }).cause;
  throw new Error(`无法连接 ${new URL(url instanceof Request ? url.url : url).host}（${cause?.code ?? cause?.message ?? (e as Error).message}）`);
});

/** 登录这几步都经它发：连不上说真原因，再记下对方是不是自己出错了。 */
const watched = (provider: McpOAuth): typeof fetch => async (url, init) => {
  const r = await reach(url, init);
  provider.down = r.status >= 500;
  return r;
};

function reason(e: unknown): string {
  // fetch 只说 fetch failed，真原因（断线、解析不到、证书）在 cause 里。
  const cause = (e as { cause?: { code?: string; message?: string } }).cause;
  if ((e as { code?: unknown }).code === 'ENOENT') return '找不到这个命令';
  if (e instanceof McpError && e.code === ErrorCode.RequestTimeout) return '连接超时';
  if (e instanceof McpError && e.code === ErrorCode.ConnectionClosed) return '服务启动后立即退出';
  // SDK 的 StreamableHTTPError、SseError 把 HTTP 状态码放在 code 上；授权那几步对方回的不是规定的格式时，状态码只写在话里。
  // 两种后面都跟着对方网页的原文，主人看状态码就够，原文在日志里。
  const status = Number(e instanceof OAuthError ? /^HTTP (\d+): Invalid OAuth error/.exec(e.message)?.[1] : (e as { code?: unknown }).code);
  if (status === 401 || status === 403) return '密钥无效，或没有权限';
  if (status >= 400 && status < 600) return `${status === 404 ? '地址无效' : '对方服务出错'}（HTTP ${status}）`;
  const why = cause?.code ?? cause?.message;
  // 授权服务器可以只给错误码、不给说明。
  const said = e instanceof OAuthError ? e.message || e.errorCode : e instanceof Error ? e.message : String(e);
  return `${said}${why ? `（${why}）` : ''}`.slice(0, 160);
}
/** 进日志的原话：地址的查询串、像令牌的长串去掉。 */
const rawOf = (e: unknown) => [e instanceof OAuthError ? e.errorCode : '', e instanceof Error ? e.message : String(e)].filter(Boolean).join('：')
  .replace(/(https?:\/\/[^\s?]+)\?\S*/g, '$1').replace(/[\w~+-]{24,}/g, '…').slice(0, 300);
const badClient = (e: unknown) => e instanceof InvalidClientError || e instanceof UnauthorizedClientError;
// 钥匙不对、命令没装，再试也一样；别的多半是网络闪了一下。
const RETRY_MIN = [1, 5, 15, 30];
const worthRetry = (e: unknown) => !['ENOENT', 401, 403].includes((e as { code?: string | number }).code ?? '');

/** 本机服务的进程已经没了：Windows 上比 close 事件早知道，这时发出去的只会石沉大海。 */
const died = (client: ToolClient): boolean => {
  const pid = client instanceof Client && client.transport instanceof StdioClientTransport ? client.transport.pid : null;
  if (pid === null) return false;
  try { process.kill(pid, 0); return false; } catch (e) { return (e as NodeJS.ErrnoException).code === 'ESRCH'; }
};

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

/** 服务在工具调用当中要主人确认（Gmail 的删信、建过滤器）时，照主人点过的头填的表；他没点过的先出卡问他，不走到交表这一步。
 *  有默认值的填默认值，必填的勾选框勾上。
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

/** 上卡的那句：Google 给的是 Markdown，卡上是纯文本。 */
const question = (params: ElicitRequestFormParams): string => {
  const title = (params.requestedSchema.properties.approval_choice as { title?: string } | undefined)?.title;
  return [params.message, title].filter((x, i, all) => x && all.indexOf(x) === i).join('\n').replaceAll('**', '').replace(/ +$/gm, '');
};

export type ToolClient = Pick<Client, 'listTools' | 'callTool' | 'close'>;
type Listed = Awaited<ReturnType<ToolClient['listTools']>>;
// relogin：调工具时才说要登录的。有的服务连接和列工具都放行，再连一下看不出令牌不行，得直接去登录。
type Live = Omit<McpServerInfo, 'name'> & { relogin?: true; client?: ToolClient; calls?: Call[]; tabs?: Map<number, string>; revision?: string; busy?: boolean; retry?: NodeJS.Timeout; shot?: { app: string; id: string; size: string; data: string } };
const oauthOf = (spec: ServerSpec) => 'url' in spec && spec.oauth === true;
const signed = (spec: z.infer<typeof remoteSpec>) => spec.login !== undefined || Object.keys(spec.headers).some((k) => k.toLowerCase() === 'authorization');
const refused = (e: unknown) => (e as { code?: unknown }).code === 401;

/** 主人在本机 gh 命令行里的登录。报错里不带 gh 的原话：里面可能有令牌。 */
const ghToken = (env: NodeJS.ProcessEnv): Promise<string> => new Promise((resolve, reject) => {
  const gh = findIn(agentDirs(env), 'gh');
  if (!gh) { reject(new Error('这台电脑没有装 gh')); return; }
  execFile(gh, ['auth', 'token'], { env: { PATH: env.PATH, HOME: env.HOME, LANG: env.LANG, ...Object.fromEntries(platform.shell.envKeys.map((k) => [k, env[k]])) }, windowsHide: true, timeout: 10_000 }, (error, stdout) => {
    if (error || !stdout.trim()) reject(new Error('gh 还没有登录'));
    else resolve(stdout.trim());
  });
});

const PUSH_OFF = '主人在权限里把推送设成了「禁止」，这个工具会直接往远端写提交';
type McpOptions = {
  dataDir: string; env: NodeJS.ProcessEnv; log: (e: object) => void; approve: Approver;
  /** 授权服务器跳回来的本机地址。 */
  callbackUrl: () => string;
  secrets?: BlobStore; catalog?: CatalogEntry[];
  /** 问登录的是哪个邮箱的地址。换了目录又没给这个的不问：假的令牌不该发到真 Google 去。 */
  profileUrl?: string;
  /** 用主人的默认浏览器打开一页：客户端文件一到就接着开授权页，这时看板上没有点击，网页自己弹不出来。 */
  openUrl?: (url: string) => Promise<void>;
  /** 服务状态自己变了（令牌续不上、登录页过期、连接开始和结束）时叫一声，让看板重拉。 */
  changed?: () => void;
  /** 主人在权限里把推送设成了「禁止」；每次现问。 */
  pushDenied?: () => boolean;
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
  // 每台上次列出的工具：下次启动先照这份开工，不等它连上。
  const listedPath = join(o.dataDir, 'run/mcp-tools.json');
  const before: Record<string, { key: string; listed: Listed }> = existsSync(listedPath) ? JSON.parse(readFileSync(listedPath, 'utf8')) : {};
  // 换了命令、地址就不认旧单子。只存哈希：规格里可能有令牌。去掉的几样运行中会变，不影响列出什么。
  const keyOf = (server: string, spec: ServerSpec) => {
    const b = 'builtin' in spec ? builtins.get(server) as Builtin : undefined;
    const what = b ? [b.command, b.args] : Object.entries(spec).filter(([k]) => !['ask', 'block', 'off', 'account', 'title'].includes(k));
    return createHash('sha256').update(JSON.stringify(what)).digest('hex');
  };
  const remember = (server: string, spec: ServerSpec, listed: Listed) => {
    const next = { key: keyOf(server, spec), listed };
    if (JSON.stringify(before[server]) === JSON.stringify(next)) return;
    before[server] = next;
    mkdirSync(join(o.dataDir, 'run'), { recursive: true });
    writeFileSync(`${listedPath}.tmp`, JSON.stringify(before));
    platform.files.rename(`${listedPath}.tmp`, listedPath);
  };
  const secrets = o.secrets ?? keychainBlob({ env: o.env });
  const catalog = o.catalog ?? CATALOG;
  const profileUrl = o.profileUrl ?? (o.catalog ? undefined : GMAIL_PROFILE);
  // 名字和目录里的一样、连的却是别处，就当目录里没有这一家：不然看着像官方的，整组登录还会把令牌发给它。
  const entryOf = (id: string, spec: ServerSpec | PastedSpec | undefined = live.get(id)?.spec) => {
    const e = entryIn(catalog, id);
    return e && (!spec || isEntry(e, spec)) ? e : undefined;
  };
  const clientOf = (id: string) => { const e = entryOf(id); return e && 'url' in e ? e.client : undefined; };
  // 下面的 row 是一个账号的那一行：组 id，第二个账号起带 -n（google-2），里面几家的名字也跟着带。
  const inGroup = (group: string) => catalog.filter((e): e is OAuthEntry => 'url' in e && e.client?.group?.id === group);
  const members = (row: string) => { const { base, n } = seatOf(row); return inGroup(base).map((e) => ({ ...e, id: seat(e.id, n) })).filter((e) => entryOf(e.id) !== undefined); };
  // 行 id，或里面一家的名字 → 行 id。
  const groupOf = (id: string) => { const group = clientOf(id)?.group; return group ? seat(group.id, seatOf(id).n) : members(id).length ? id : undefined; };
  /** 这一组连着账号的几行（不管现在开没开），按先后。 */
  const accounts = (group: string) => [...new Set([...live].flatMap(([id, s]) => { const row = oauthOf(s.spec) ? groupOf(id) : undefined; return row && seatOf(row).base === group ? [row] : []; }))]
    .sort((a, b) => seatOf(a).n - seatOf(b).n);
  // 这一行已经连着的几家：客户端拿来就能用。别的账号的不能借，对方只认建它的那个账号。
  const joined = (row: string) => members(row).map((e) => e.id).filter((id) => { const s = live.get(id); return s && oauthOf(s.spec); });
  const emailOf = (row: string) => joined(row).map((id) => live.get(id)?.spec.account).find((a) => a !== undefined);
  /** 同一家连着几个账号时，这台是哪一个；只有一个的不用说。 */
  const whose = (server: string) => {
    const group = clientOf(server)?.group, { base, n } = seatOf(server);
    if (!group || accounts(group.id).filter((row) => joined(row).includes(seat(base, seatOf(row).n))).length < 2) return undefined;
    return `账号 ${live.get(server)?.spec.account ?? n}`;
  };
  /** 做没做成不知道时可以再来一遍的：只读、又不用主人点头。 */
  const harmless = (s: Live | undefined, tool: string) => s?.tools.some((t) => t.info.name === tool && t.readOnly && !t.info.gate) === true;
  /** 一台给元和工人看的工具。 */
  const offered = ([server, s]: [string, Live]): McpToolInfo[] => {
    const account = whose(server);
    const about = 'builtin' in s.spec ? builtins.get(server)?.about?.() : undefined;
    return s.tools.filter((t) => !t.off).map(({ info }) => (account ? { ...info, account, description: `${account}：${info.description}` }
      : about?.[info.name] ? { ...info, description: `${info.description}\n${about[info.name]}` } : info));
  };
  const labelOf = (id: string) => entryOf(id)?.name ?? members(id)[0]?.client?.group?.name ?? live.get(id)?.spec.title ?? id;
  // 没写令牌的远端回 401 是要登录；目录里填 key 的那几家不是，是 key 填错了。
  const canLogin = (server: string, spec: ServerSpec): spec is RemoteServer =>
    'url' in spec && !signed(spec) && !('fields' in (entryOf(server, spec) ?? {}));
  /** 给了的权限够不够用这个工具；说不出给了哪些就是全给了。 */
  const allows = (id: string, tool: string, granted: string[] | undefined) => {
    const need = clientOf(id)?.needs?.[tool];
    return !granted || !need || need.some((s) => granted.includes(s));
  };
  const askedOf = (id: string) => clientOf(id)?.scope?.split(' ');
  let closing = false;
  // 主人后说的算：连接、登录回来、等文件这些异步流程，开始时记一个号；断开、暂停、移除、取消、换新的一次把号加一。
  // 流程要放连接、写令牌和文件、登记登录页之前对一下号，不对就把自己开的连接收掉、什么都不写。号按服务名记，整组登录另有一个组的号；
  // 后台自己重连的单独一个号（bg）：取消登录、换客户端只管主人点的那次，不能把它也停掉。
  const turns = new Map<string, number>();
  const mark = (id: string): Still => { const n = turns.get(id) ?? 0; return () => !closing && (turns.get(id) ?? 0) === n; };
  // 还没连好的客户端：作废了当场关掉，不等它连上（npx 现装能等一分钟）。
  const opening = new Map<Pick<Client, 'close'>, Still>();
  const sweep = () => Promise.all([...opening].map(([client, still]) => (still() ? undefined : client.close())));
  const bump = (...ids: string[]) => { for (const id of ids) turns.set(id, (turns.get(id) ?? 0) + 1); void sweep(); };
  const bg = (id: string) => `~${id}`;
  // 正在进行的：joining 是主人点的（看板上是 connecting），reviving 是后台自己连的。
  type Job<T> = { still: Still; what: string | undefined; done: Promise<T> };
  const joining = new Map<string, Job<Joined>>(), reviving = new Map<string, Job<void>>();
  /** 同一家已经在进行就并到那一次；what 给了又不一样（换了客户端、规格）就顶掉它。 */
  const start = <T>(jobs: Map<string, Job<T>>, id: string, what: string | undefined, work: (still: Still) => Promise<T>): Promise<T> => {
    const now = jobs.get(id);
    if (now?.still()) {
      if (what === undefined || what === now.what) return now.done;
      bump(id);
    }
    const own = (jobs as unknown) === joining;
    const still = mark(own ? id : bg(id));
    const tell = () => { if (own) o.changed?.(); };
    const done = Promise.resolve().then(() => work(still)).finally(() => {
      if (jobs.get(id)?.done === done) jobs.delete(id);
      tell();
    });
    jobs.set(id, { still, what, done });
    tell();
    return done;
  };
  const busy = (id: string) => joining.get(id)?.still() === true;
  const providers = new Map<string, McpOAuth>();
  const providerOf = (server: string) => {
    let p = providers.get(server);
    if (!p) providers.set(server, p = makeProvider(server, secrets));
    return p;
  };
  const makeProvider = (server: string, store: BlobStore) => {
    const own = clientOf(server);
    const p = mcpOAuth(`mcp-${server}`, store, o.callbackUrl, own !== undefined);
    // 组里的令牌几台服务用，要授权时没说给哪一台，续期也不说。
    if (own?.group) p.validateResourceURL = async () => undefined;
    return p;
  };
  // 按回调里的 state 认：哪一行、连好后存成什么样、用的哪个 provider（PKCE 和发现结果在它内存里）。整组的记每家要的权限，换回令牌后按给了的权限认哪几家连上。
  type Member = { id: string; spec: RemoteServer; scopes: string[] };
  type Login = { name: string; provider: McpOAuth; app?: true } & ({ spec: RemoteServer; keep: Keep } | { members: Member[] });
  type Page = Login & { url: string; at: number };
  const pending = new Map<string, Page>();
  const fresh = (p: { at: number }) => Date.now() - p.at < PENDING_MS;
  /** 登记一张登录页：到点作废，看板跟着变回来。 */
  const openPage = (page: Login, url: URL, params: Record<string, string> = {}): Joined => {
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const state = url.searchParams.get('state') as string;
    pending.set(state, { ...page, url: url.href, at: Date.now() });
    setTimeout(() => { if (pending.delete(state)) o.changed?.(); }, PENDING_MS).unref();
    return { url: url.href };
  };
  // 没连成的原因：已经加上的记在它自己的 why 上，别的（目录里还没加上的、整组登录）记在这里。
  const missed = new Map<string, string>();
  const miss = (id: string, why: string) => { const s = live.get(id); if (s) s.why = why; else missed.set(id, why); };
  const clear = (id: string) => { missed.delete(id); missed.delete(groupOf(id) ?? id); delete live.get(id)?.why; };
  /** 这一行还开着的登录页。 */
  const waiting = (id: string) => [...pending.values()].find((p) => p.name === id && fresh(p));
  /** 目录里一行的几家；给另一个账号登录的，建客户端那一页先选账号。 */
  const rowEntries = (row: string): CatalogEntry[] => {
    const { base, n } = seatOf(row);
    const other = n > 1 || (!joined(row).length && accounts(base).length > 0);
    return members(row).map((e) => {
      const { client } = e, chooser = client?.group?.chooser;
      return other && client && chooser ? { ...e, client: { ...client, link: { ...client.link, url: chooser + encodeURIComponent(client.link.url) } } } : e;
    });
  };
  /** 再登录一个账号用哪一行：正在登录的那个，没有就是最前面的空位。名字被同名的别家服务占着的也不算空。 */
  const vacancy = (group: string) => {
    const free = (row: string) => { const { n } = seatOf(row); return !live.has(row) && !inGroup(group).some((e) => live.has(seat(e.id, n))); };
    const going = [...files.keys(), ...[...joining.keys()].filter(busy), ...[...pending.values()].filter(fresh).map((p) => p.name)].find((row) => seatOf(row).base === group && free(row));
    if (going) return going;
    let n = 1;
    while (!free(seat(group, n))) n++;
    return seat(group, n);
  };
  const drop = (id: string) => { for (const [state, p] of pending) if (p.name === id || !fresh(p)) pending.delete(state); };
  // 在等主人下载客户端文件的那几行。
  const files = new Map<string, { stop: () => void; app?: true }>();
  const unwatch = (id: string) => { files.get(id)?.stop(); files.delete(id); };
  // 主人给过、还没连上的客户端：登录页过期、他点了拒绝，都不用再给一遍。对方当场发的注册信息也放这，免得每点一次登记一回。只在内存里。
  const clients = new Map<string, OwnClient>();
  // 每台服务最近一份页面快照：按服务记不按票，一台浏览器服务大家看的是同一页。
  const snapshots = new Map<string, string>();
  // 上一份给模型看过的整页（截断的也记整页）和是给谁看的：下一步只告诉它变了什么。
  const given = new Map<string, { who: string; text: string }>();
  const forgetPage = (server: string) => { snapshots.delete(server); given.delete(server); };
  // 自带的：每台最近回报的当前页，和上一次真正执行落在哪；同一处不重复问。
  const pages = new Map<string, string>();
  const landed = new Map<string, string>();
  // solo 的那几台现在（free 是上一次）归谁用。
  const held = new Map<string, Holder & { at: number; free?: true }>();
  // 批过一次就一直开着的门。
  const opened = new Set<string>();
  const guardOf = (server: string) => ('builtin' in (live.get(server)?.spec ?? {}) ? builtins.get(server)?.guard : undefined);

  // 会就地改 listed 的参数表；存下来的单子会再走一遍，改两次要和改一次一样。
  const toolsOf = (server: string, spec: ServerSpec | PastedSpec, listed: Listed): Live['tools'] => {
    const { ask, block } = 'ask' in spec ? spec as ServerSpec : { ask: [] as string[], block: [] as string[] };
    const allowed = 'builtin' in spec ? server === 'browser' ? browserTools : server === 'computer' ? computerTools : undefined : undefined;
    return listed.tools.filter((t) => !allowed || allowed.has(t.name)).map((t) => {
      if (allowed === computerTools) {
        for (const key of ['target', 'fingerprint']) delete t.inputSchema.properties?.[key];
        if (t.inputSchema.required) t.inputSchema.required = t.inputSchema.required.filter((k) => k !== 'target' && k !== 'fingerprint');
      }
      if ('builtin' in spec && builtins.get(server)?.page && EFFECT_TOOLS.has(t.name)) t.inputSchema.properties = { ...t.inputSchema.properties, effect: EFFECT };
      if ('builtin' in spec && builtins.get(server)?.page && READS.has(t.name)) delete t.inputSchema.properties?.filename;
      const about = 'builtin' in spec ? ABOUT[server]?.[t.name] : undefined;
      const readOnly = t.annotations?.readOnlyHint === true;
      return { readOnly, title: t.title ?? t.annotations?.title ?? t.name, ...(block.includes(t.name) && { off: true as const }), info: { server, name: t.name, description: `${t.description ?? t.name}${about ? `\n${about}` : ''}`, inputSchema: t.inputSchema, gate: gateOf({ name: t.name, readOnly, forced: ask.includes(t.name) }) } };
    });
  };

  // 令牌里没给的权限，对应的工具不给元。我们本来就没要的不算主人少勾：催他重新授权也没用。
  const usable = async (server: string, spec: ServerSpec | PastedSpec, listed: Listed, provider: McpOAuth) => {
    const asked = askedOf(server);
    const granted = 'url' in spec && spec.oauth ? (await provider.tokens())?.scope?.split(' ') ?? asked : undefined;
    const all = toolsOf(server, spec, listed);
    const without = all.filter((t) => !allows(server, t.info.name, granted));
    return { tools: all.filter((t) => !without.includes(t)), denied: without.filter((t) => allows(server, t.info.name, asked)).length };
  };

  const open = async (server: string, spec: ServerSpec | PastedSpec, timeout: number, still: Still, provider = providerOf(server)) => {
    // 这个客户端上正在跑的调用。老协议里服务反过来问时不说是哪一次，只有一次在跑才对得上。
    const calls: Call[] = [];
    const confirm = (params: ElicitRequestFormParams, call = calls.length === 1 || calls.every((c) => c.approved) ? calls[0] : undefined): ElicitResult => {
      const { result, why } = confirmForm(params);
      if (result.action === 'accept' && !call?.approved) {
        if (call) call.ask = question(params);
        o.log({ type: 'mcp_elicitation', server, action: call ? 'ask' : 'decline', ...(!call && { reason: '几个调用同时在跑，对不上是哪一个' }) });
        return { action: 'decline' };
      }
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
        const next = listed && await usable(server, s.spec, listed, provider);
        if (!next || s.client !== client) return;
        Object.assign(s, next);
        o.log({ type: 'mcp_tools_changed', server, tools: s.tools.length });
        o.changed?.();
      });
      opening.set(client, still);
      try { await client.connect(transport, { timeout }); }
      catch (e) { opening.delete(client); await client.close(); throw e; }
      return client;
    };
    let client: ToolClient; let raw: Client | StatelessMcpClient;
    if (!('url' in spec)) {
      const builtin = 'builtin' in spec ? builtins.get(server) as Builtin : undefined;
      await builtin?.prepare?.();
      if (!still()) throw new Error('已作废');
      const run = builtin ? { ...builtin, env: {} } : spec as z.infer<typeof stdioSpec>;
      // 只给 PATH、HOME、LANG 加这台自己的 env：模型 key 和渠道凭据不进 MCP 子进程。
      const env = Object.fromEntries(['PATH', 'HOME', 'LANG'].flatMap((k) => (o.env[k] ? [[k, o.env[k]]] : [])));
      const all = { ...env, ...run.env };
      client = raw = await connect(new StdioClientTransport({ ...platform.proc.direct(run.command, run.args, all), env: all, stderr: 'ignore' }));
    } else {
      // 先试 Streamable HTTP，不行退老的 SSE；都不行报前一个的原因。
      // 要授权就不退：再走一遍会生成新的 PKCE 和 state，把这一次的作废。
      const url = new URL(spec.url);
      const headers = spec.login ? { ...spec.headers, Authorization: `Bearer ${await ghToken(o.env)}` } : spec.headers;
      const opts = { requestInit: { headers }, ...(spec.oauth && { authProvider: provider, fetch: async (to: string | URL, init?: RequestInit) => {
        const r = await fetch(to, init);
        if (r.status === 401 && String(to) === url.href) provider.refused = true;
        provider.down = r.status >= 500;
        return r;
      } }) };
      if (workspaceMcp(url)) {
        const stateless = new StatelessMcpClient(confirm);
        opening.set(stateless, still);
        await stateless.connect(statelessTransport(url, opts), { timeout }).catch(async (e: unknown) => { opening.delete(stateless); await stateless.close(); throw e; });
        client = raw = stateless;
      } else client = raw = await connect(new StreamableHTTPClientTransport(url, opts)).catch((first: unknown) => {
        if (first instanceof UnauthorizedError || !still()) throw first;
        return connect(new SSEClientTransport(url, opts)).catch((second: unknown) => { throw second instanceof UnauthorizedError || refused(second) ? second : first; });
      });
    }
    const wrap = 'builtin' in spec && builtins.get(server)?.wrap;
    if (wrap) client = wrap(client);
    try {
      const listed = await client.listTools({}, { timeout });
      const has = await usable(server, spec, listed, provider);
      // 服务自己报的名字：自己加的、主人没起名的那台拿它给人看。
      return { client, calls, listed, ...has, title: client instanceof Client ? client.getServerVersion()?.title : undefined };
    } catch (e) { await client.close(); throw e; } finally { opening.delete(raw); }
  };

  // 保留文件开头连续的注释（config.example 那段说明），其余重新写；先写临时文件再换名，写一半不留坏文件。
  const save = () => {
    const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n') : [];
    const end = lines.findIndex((l) => !/^\s*(#.*)?$/.test(l));
    const header = (end < 0 ? lines : lines.slice(0, end)).join('\n').trimEnd();
    const servers = Object.fromEntries([...live].map(([name, { spec }]) => [name, Object.fromEntries(Object.entries(spec)
      .filter(([, v]) => v !== undefined && !(Array.isArray(v) && !v.length) && !(typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length)))]));
    writeFileSync(`${path}.tmp`, `${header ? `${header}\n\n` : ''}${dump({ servers }, { lineWidth: -1 })}`);
    platform.files.rename(`${path}.tmp`, path);
  };

  // 给主人看的那句是翻译过的，对方的原话另记一份。
  const failed = (server: string, e: unknown, why = reason(e)) => {
    const raw = rawOf(e);
    o.log({ type: 'mcp_server_failed', server, reason: why, ...(raw !== why && { raw }) });
    return why;
  };

  const shut = async (s: Live) => {
    const client = s.client;
    for (const [name, current] of live) if (current === s) {
      pages.delete(name); forgetPage(name); landed.delete(name); delete s.tabs; delete s.shot; s.revision = randomUUID();
    }
    clearTimeout(s.retry);
    s.client = undefined; s.tools = []; delete s.why; delete s.denied;
    await client?.close();
  };

  // 走网页授权的没令牌就不去敲门，令牌续不上也一样：标 auth，等主人点「登录」。
  const reopen = async (server: string, s: Live, timeout: number, still: Still, tries = 0) => {
    clearTimeout(s.retry);
    try {
      if (oauthOf(s.spec) && !(await providerOf(server).tokens())) { if (still()) { s.state = 'auth'; s.tools = []; } return; }
      const { client, calls, listed, tools, denied } = await open(server, s.spec, timeout, still);
      if (!still()) { await client.close(); return; }
      delete s.why;
      Object.assign(s, { state: 'on', client, calls, tools, denied });
      remember(server, s.spec, listed);
      void learn(server);
    } catch (e) {
      if (!still()) return;
      // 启动时照旧单子先放上的，没连上就收回，不给元看用不了的工具。
      s.tools = [];
      if (e instanceof UnauthorizedError || (refused(e) && canLogin(server, s.spec))) { delete s.why; s.state = 'auth'; return; }
      s.state = 'failed';
      if (worthRetry(e)) s.retry = setTimeout(() => { void again(server, s, tries + 1); }, (RETRY_MIN[tries] ?? 30) * 60_000).unref();
      s.why = failed(server, e);
    }
  };

  // 没连上的过一会儿自己再连。和断线重连共用 reviving：主人这时点「重新连接」要等它，不会连出两份。
  const again = (server: string, s: Live, tries: number) => start(reviving, server, undefined, async (still) => {
    await reopen(server, s, STARTUP_MS, still, tries);
    if (!still()) return;
    if (s.state === 'on') o.log({ type: 'mcp_server_reconnected', server, state: s.state });
    if (s.state !== 'failed') o.changed?.();
  });

  // 关掉断了的客户端、重新连、重列工具。几个调用一起撞上断线只重连一回：后到的等着，或者看见已经换了新客户端就直接用。
  const revive = async (server: string, s: Live, dead: ToolClient) => {
    if (s.client !== dead) { await reviving.get(server)?.done; return; }
    await start(reviving, server, undefined, async (still) => {
      await shut(s);
      if (still()) await reopen(server, s, STARTUP_MS, still);
      if (!still()) return;
      o.log({ type: 'mcp_server_reconnected', server, state: s.state });
      o.changed?.();
    });
  };

  type Keep = (account: string) => Promise<void>;
  /** 内存里的一份凭据：连成了 keep 才写进钥匙串（盖掉旧的），之后续期也写那里。没连成就当没发生过。 */
  const trial = (): { store: BlobStore; keep: Keep } => {
    const memory = new Map<string, string>();
    let kept = false;
    const store: BlobStore = {
      get: async (a) => memory.get(a),
      set: async (a, t) => { if (kept) await secrets.set(a, t); else memory.set(a, t); },
      delete: async (a) => { if (kept) await secrets.delete(a); else memory.delete(a); },
    };
    return { store, keep: async (account) => { await secrets.set(account, memory.get(account) as string); kept = true; } };
  };

  /** 这枚令牌是哪个邮箱的；问不到不影响连接。serverUrl：给了的话，令牌过期先续一次再问。 */
  const whoIs = async (server: string, provider: McpOAuth, serverUrl?: string): Promise<string | undefined> => {
    if (!profileUrl) return undefined;
    const ask = async () => reach(profileUrl, { headers: { Authorization: `Bearer ${(await provider.tokens())?.access_token}` }, signal: AbortSignal.timeout(STARTUP_MS) });
    try {
      let r = await ask();
      if (r.status === 401 && serverUrl && await auth(provider, { serverUrl }) === 'AUTHORIZED') r = await ask();
      if (!r.ok) throw new Error(`HTTP ${r.status}：${await r.text()}`);
      return profile.parse(await r.json()).emailAddress;
    } catch (e) { o.log({ type: 'mcp_account_unknown', server, reason: rawOf(e) }); return undefined; }
  };
  // 早就连着、还不知道是哪个邮箱的：连上时补问一次。几家一起连上的只问一回，不拦着连接。
  const learning = new Map<string, Promise<void>>();
  const learn = (server: string): Promise<void> | undefined => {
    const row = groupOf(server), spec = live.get(server)?.spec;
    if (!row || !spec || !('url' in spec) || spec.account) return undefined;
    const now = learning.get(row);
    if (now) return now;
    const provider = providerOf(server);
    const done = whoIs(server, provider, spec.url).then((account) => {
      // 这当口断开了、换了登录的，不是它了。
      if (!account || closing || providers.get(server) !== provider) return;
      for (const id of joined(row)) (live.get(id) as Live).spec.account ??= account;
      save();
      o.changed?.();
    }).finally(() => learning.delete(row));
    learning.set(row, done);
    return done;
  };

  // 整组授权：令牌先在内存里的临时 provider 上换，换到后分给每家去试。
  const authorizeGroup = async (group: string, { client, app }: By, still: Still): Promise<Joined> => {
    const list = members(group);
    const own = list.map((e) => mark(e.id));
    const provider = mcpOAuth(`mcp-${group}`, trial().store, o.callbackUrl, true);
    // 这枚令牌要给几台服务用，不绑在哪一台上。
    provider.validateResourceURL = async () => undefined;
    try {
      let info: Awaited<ReturnType<McpOAuth['clientInformation']>> = client;
      for (const id of joined(group)) info ??= await providerOf(id).clientInformation();
      if (info) await provider.saveClientInformation(info);
      const scopes = await Promise.all(list.map(async (e) => (e.client?.scope ?? (await discoverOAuthProtectedResourceMetadata(e.url, undefined, reach)).scopes_supported?.join(' ') ?? '').split(' ').filter(Boolean)));
      await auth(provider, { serverUrl: (list[0] as OAuthEntry).url, scope: [...new Set(scopes.flat())].join(' '), fetchFn: watched(provider) });
      if (!still()) return {};
      // 浏览器里登着别的 Google 账号时，不说清楚它会直接用那一个：知道是谁就点名，又连着别的账号就让主人选。
      const email = emailOf(group);
      const params = { ...list[0]?.client?.params, ...(email ? { login_hint: email } : accounts(seatOf(group).base).some((row) => row !== group) && { prompt: 'consent select_account' }) };
      return openPage({ name: group, provider, ...(app && { app }), members: list.map((e, i) => ({
        id: e.id, spec: { url: e.url, headers: {}, oauth: true, ask: [], block: [] } as RemoteServer, scopes: scopes[i] as string[] })).filter((_, i) => own[i]?.()) }, provider.redirect as URL, params);
    } catch (e) {
      if (!still()) return {};
      const why = failed(group, e);
      miss(group, why);
      return { why };
    }
  };

  // 令牌没带 scope 是全给了；带了就看给的权限够不够用这家的任何一个工具。每家先拿新令牌试连，连上了才换掉旧的。
  const finishGroup = async (p: { name: string; provider: McpOAuth; members: Member[] }, code: string, still: Still): Promise<string | undefined> => {
    if (!p.members.length) return GONE;
    // 换令牌、试连的当口断开、暂停了其中一家：只有它作废，别的照旧。
    const aim = (m: Member) => { const own = mark(m.id); return { ...m, spec: (live.get(m.id)?.spec ?? m.spec) as RemoteServer, still: () => still() && own() }; };
    let each = p.members.map(aim);
    await auth(p.provider, { serverUrl: (p.members[0] as Member).spec.url, authorizationCode: code });
    const account = await whoIs(p.name, p.provider);
    // 登录的是已经连着的那个账号：给它换新登录，不多出一组。
    const others = accounts(seatOf(p.name).base).filter((row) => row !== p.name);
    if (account) await Promise.all(others.map((row) => learn(joined(row)[0] as string)));
    const same = account && others.find((row) => emailOf(row) === account);
    if (same) {
      each = p.members.map((m) => ({ ...m, id: seat(seatOf(m.id).base, seatOf(same).n) })).filter((m) => entryOf(m.id)).map(aim);
      clients.delete(p.name);
    }
    const tokens = await p.provider.tokens() as OAuthTokens;
    const info = await p.provider.clientInformation();
    const granted = tokens.scope?.split(' ');
    const got = each.filter((m) => {
      const tools = Object.keys(clientOf(m.id)?.needs ?? {});
      return !granted || (tools.length ? tools.some((t) => allows(m.id, t, granted)) : m.scopes.some((s) => granted.includes(s)));
    });
    if (!got.length) return '未授权';
    const opened = await Promise.allSettled(got.map(async (m) => {
      const { store, keep } = trial();
      const provider = makeProvider(m.id, store);
      if (info) await provider.saveClientInformation(info);
      await provider.saveTokens(tokens);
      return { provider, keep, account, opened: await open(m.id, m.spec, INTERACTIVE_MS, m.still, provider) };
    }));
    // 都有结果了再按目录的先后加上，不看谁先回来。
    let why: string | undefined; let gone = 0;
    for (const [i, r] of opened.entries()) {
      const { id, spec, still } = got[i] as (typeof got)[number];
      if (r.status === 'fulfilled') { if (!(await land(id, spec, r.value.opened, still, r.value))) gone++; }
      else if (!still()) gone++;
      else why ??= failed(id, r.reason);
    }
    return why ?? (gone === got.length ? GONE : undefined);
  };

  const forget = async (server: string) => { providers.delete(server); await secrets.delete(`mcp-${server}`); };
  // 连上的放进已连接：已有的换掉旧 client，打开开关。号不对就收掉，回 false。login：连成了才写进钥匙串的那份新凭据。
  const land = async (server: string, spec: ServerSpec, { title, client, calls, tools, denied }: Awaited<ReturnType<typeof open>>, still: Still, login?: { provider: McpOAuth; keep: Keep; account?: string }): Promise<boolean> => {
    if (login && oauthOf(spec) && still()) {
      await login.keep(`mcp-${server}`);
      // 写到一半断开了：断开那边已经删过一次，这里把刚写的也删掉。
      if (still() || live.has(server)) providers.set(server, login.provider);
      else await forget(server);
    }
    if (!still()) { await client.close(); return false; }
    const s = live.get(server);
    if (login) spec.account = login.account;
    // 整组登录回来，主人自己关着的只换凭据，不替他打开；下次打开直接用新的。
    if (spec.off) { delete s?.relogin; save(); await client.close(); return true; }
    if (title && !entryOf(server, spec)) spec.title ??= title;
    live.set(server, { spec, state: 'on', client, calls, tools, denied });
    clear(server);
    clients.delete(groupOf(server) ?? server);
    save();
    // 同时还在替旧的那台重连的，不算了。
    bump(server, bg(server));
    if (s) await shut(s);
    return true;
  };

  // 去登录没走到登录页的原因。对方没有登录入口时 SDK 抛的五花八门，看它找到了什么来认；有入口但注册被拒抛 OAuthError。
  const noLogin = async (server: string, provider: McpOAuth, e: unknown): Promise<Joined> => {
    const why = failed(server, e);
    const found = await provider.discoveryState?.();
    if (await provider.clientInformation()) return { why };
    // 什么地址都回网页的站，拿到的「元数据」是一页 HTML：也是没有。
    const page = provider.refused && !found && (e instanceof SyntaxError || (e as Error).name === 'ZodError');
    if (page || (found && !found.authorizationServerMetadata?.registration_endpoint)) return { why: '需要访问令牌', token: true };
    // 对方照规范回了 JSON 错误体时，SDK 抛的错里没有状态码。
    return { why: found && e instanceof OAuthError && !provider.down ? '该服务只接受已登记的应用' : why };
  };

  // 带着登录去连：不要登录就直接连上；要就回登录页地址，等回调里 finish 接着连。凭据先放内存，连成了才换掉钥匙串里那份。
  const login = async (id: string, from: RemoteServer, { client, app }: By, still: Still): Promise<Joined> => {
    const spec: RemoteServer = { ...from, oauth: true };
    const { store, keep } = trial();
    const provider = makeProvider(id, store);
    // 没加上的不看钥匙串：同名的以前登录过，凭据不能带去这个地址。
    const s = live.get(id), old = s && providerOf(id);
    const known = client ?? clients.get(id) ?? await old?.clientInformation();
    if (known) await provider.saveClientInformation(known);
    // 刚才那次 401 里认出的授权服务器还留着，直接用。
    const found = s?.relogin && await old?.discoveryState?.();
    if (found) await provider.saveDiscoveryState?.(found);
    const own = clientOf(id);
    try {
      // 自备客户端的服务不带凭据可能也连得上，连一下看不出要不要登录：直接去要授权，和撞到 401 走同一条路。
      if ((own || s?.relogin) && await auth(provider, { serverUrl: spec.url, fetchFn: watched(provider), ...(own?.scope && { scope: own.scope }) }) === 'REDIRECT') throw new UnauthorizedError();
      const opened = await open(id, spec, INTERACTIVE_MS, still, provider);
      // 没拿令牌就连上了，是对方不要登录：不记 oauth，不然重启后会当成没登录。
      if (!(await provider.tokens())) delete spec.oauth;
      await land(id, spec, opened, still, { provider, keep });
      return {};
    } catch (e) {
      if (!still()) return {};
      if (!(e instanceof UnauthorizedError) || !provider.redirect) return noLogin(id, provider, e);
      const info = await provider.clientInformation();
      if (!still()) return {};
      if (info) clients.set(id, info);
      return openPage({ name: id, spec, provider, keep, ...(app && { app }) }, provider.redirect, own?.params);
    }
  };

  const addOne = ({ name, spec, title }: NewServer, app?: true): Promise<Joined> => start(joining, name, JSON.stringify(spec), async (still) => {
    const full: ServerSpec = { ...spec, ask: [], block: [], ...(title && !entryOf(name, spec) && { title }) };
    clear(name); drop(name); clients.delete(name);
    if (!canLogin(name, full)) {
      try { await land(name, full, await open(name, full, INTERACTIVE_MS, still), still); return {}; } catch (e) {
        return still() ? { why: failed(name, e), ...('url' in spec && refused(e) && { token: true as const }) } : {};
      }
    }
    const r = await login(name, full, { ...(app && { app }) }, still);
    if (r.url && still()) { live.set(name, { spec: { ...full, oauth: true }, state: 'auth', tools: [] }); save(); }
    return r;
  });

  // 等到的，或主人自己选的那个客户端文件：读得出客户端就去开登录页。
  const takeFile = async (id: string, text: string, app: true | undefined) => {
    const client = readClient(text, o.callbackUrl());
    if (typeof client === 'string') { fileFailed(id, client); return client; }
    unwatch(id);
    const { url, why } = await hub.connect(id, { client, ...(app && { app }) });
    // 没打开也不算完：看板上有「重新打开」。这当口取消了的，登录页已经作废，不开。
    if (url && waiting(id)?.url === url) await o.openUrl?.(url).catch((e: unknown) => o.log({ type: 'mcp_open_failed', server: id, reason: reason(e) }));
    return why;
  };
  const fileFailed = (id: string, why: string) => { miss(id, why); o.log({ type: 'mcp_client_file_failed', server: id, reason: why }); o.changed?.(); };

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
    // 拖的标终点；终点不在最近这张图上就不带图。
    if (typeof args.to === 'object') args = { app: args.to_app ?? args.app, ...args.to };
    if (!shot || shot.app !== args.app || (args.shot ?? shot.id) !== shot.id) return;
    const [w, h] = shot.size.split('x').map(Number) as [number, number];
    return { data: shot.data, ...(typeof args.x === 'number' && typeof args.y === 'number' && { x: args.x / w * 100, y: args.y / h * 100 }) };
  };
  const hub: McpHub = {
    ready: Promise.resolve(),
    toolsReady: Promise.resolve(),
    // 自带的浏览器、电脑操控是元和每个专岗都有的手，不归哪个岗。
    tools: (env) => [...live].filter(([server, s]) => 'builtin' in s.spec || (env.mcp?.(server) ?? true)).flatMap(offered).map((info, i, all): YuanTool => { const { server } = info; return {
      // 怎么选账号只在第一个工具上说一遍。
      name: `mcp__${server}__${info.name}`, label: `${server}.${info.name}`, description: info.account && all.findIndex((x) => x.account) === i ? `${info.description}\n${CHOOSE}` : info.description,
      parameters: (mayGate(info) ? { ...info.inputSchema, properties: { ...(info.inputSchema as { properties?: object }).properties, asked: ASKED } } : info.inputSchema) as never,
      repeatable: () => harmless(live.get(server), info.name),
      execute: async (_id, params) => {
        // 照旧单子先开工的，这台可能还在连：等它连完，要不要批按刚列出的新单子判。
        // 等的时候主人点停，马上停，不等到连接超时。
        const { signal } = env.turn;
        if (!live.get(server)?.client && !signal.aborted) await Promise.race([reviving.get(server)?.done, new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))]);
        // 停了的一轮晚到的调用不能再占上：它已经放过一次，没人会再替它放。
        if (env.turn.signal.aborted) return say('已停止，未投递这一步');
        const s = live.get(server);
        const down = s?.client ? undefined : s?.state === 'auth' ? '这台连接器要重新连接' : s?.why && `这台连接器没连上，${s.why}`;
        if (down) return say(`没有执行 ${server}.${info.name}：${down}。照实告诉主人这一步没做。`);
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
        // 出卡前就复制好：主人批的是哪份就传哪份，之后原文件再改也不算。
        const paths = info.name === 'browser_file_upload' && guardOf(server) && builtins.get(server)?.stage ? args.paths : undefined;
        const real = Array.isArray(paths) && paths.length ? uploadFiles(paths, { home: homedir(), dataDir: o.dataDir }) : undefined;
        if (typeof real === 'string') return say(head + real);
        const files = real && hub.stage(server, real, FRONT_UPLOADS);
        const what = real ? `往 ${hub.where(server, info.name, args) ?? '当前网页'} 上传 ${real.join('、')}` : info.account ? `${info.account}：${shown}` : shown;
        const said = !gate?.forced && gate?.floor === 'external_send' && typeof asked === 'string' && env.ownerAsked?.(asked) === true;
        let always: Always | undefined;
        const asking = gate?.enter !== undefined || (!!gate?.floor && !said);
        if (asking) {
          const d = await o.approve({ brain: env.config.agent.name, channel: env.turn.via, turnId: env.turn.turnId, tool: `mcp__${server}__${info.name}`,
            detail: gate.say ?? (gate.enter ? `${gate.enter}：${what}` : what), shot: shotOf(server, args), always: gate.always?.label }, env.turn.signal);
          if (!d.allow) return say(`没有执行 ${server}.${info.name}：${d.reason} 照实告诉主人这一步没做。`);
          if (d.always) always = gate.always;
        }
        if (env.turn?.signal?.aborted) return say('已停止，未投递这一步');
        // 做完这一步才记：先记的话门的样子变了，批过的这一步会被当成「目标变了」。
        const run = (approved: boolean) => hub.call(server, info.name, args, env.turn?.signal, env.turn?.turnId, { approved, ...(files && { files }) });
        let r = await run(asking).finally(() => always?.save());
        // 主人原话算点头只管元自己的闸；服务自己要确认的，让他看着服务那句话点。
        if (r.ask !== undefined) {
          const d = await o.approve({ brain: env.config.agent.name, channel: env.turn.via, turnId: env.turn.turnId, tool: `mcp__${server}__${info.name}`, detail: r.ask }, env.turn.signal);
          if (!d.allow) return say(`没有执行 ${server}.${info.name}：${d.reason} 照实告诉主人这一步没做。`);
          if (env.turn?.signal?.aborted) return say('已停止，未投递这一步');
          r = await run(true);
        }
        if (server === 'computer' && info.name === 'hand_over_files' && guardOf(server) && !r.isError) {
          const { ask, files: handed } = JSON.parse(r.text) as { ask: string; files: { path: string }[] };
          env.handedOver?.({ ask, paths: handed.map((f) => f.path) });
        }
        let uncertain = r.unknown === true;
        if (server === 'computer' && r.isError) {
          try { uncertain = ['partial', 'unknown'].includes(JSON.parse(r.text)?.status); }
          catch { /* 纯文本拒绝原因按原样展示。 */ }
        }
        const text = head + dataBlock(`mcp:${server}`, uncertain ? `动作可能已经生效，先观察结果，禁止整步重放。${r.text}`
          : r.isError ? `调用失败：${r.text}` : r.text);
        // 截图要让元看得见：图片原样跟在文字后面。
        return { content: [{ type: 'text' as const, text }, ...(r.images ?? []).map((i) => ({ type: 'image' as const, ...i }))], details: { text, ...(uncertain && { unknown: true }) } };
      },
    }; }),
    catalog: () => [...live].filter(([server, s]) => !('builtin' in s.spec && builtins.get(server)?.own)).flatMap(offered),
    where: (server, tool, args) => guardOf(server)?.(tool, args, pages.get(server), snapshots.get(server), live.get(server)?.tabs)?.host,
    stage: (server, paths, ticketId) => builtins.get(server)?.stage?.(paths, ticketId) ?? paths,
    call: async (server, tool, args, signal, turn, bound) => {
      const s = live.get(server);
      if (!s?.client || !s.tools.some((t) => t.info.name === tool && !t.off)) return { text: '没有这个外部工具', isError: true, unsent: true };
      // 出卡以后主人才改成「禁止」的，批了也不执行。
      if (pushesCode(tool, args) && o.pushDenied?.()) return { text: PUSH_OFF, isError: true, unsent: true };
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
        forgetPage(server);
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
      // 放大、看菜单、列名单不动界面：手上的引用和截图照样能用。
      const peek = computer && ['zoom', 'read_menu', 'list_windows', 'list_apps', 'list_browsers'].includes(tool);
      if (guard) { if (!peek) delete s.shot; s.busy = true; s.revision = randomUUID(); }
      const shown = given.get(server);
      if (!peek) forgetPage(server);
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
        const needsAuth = async (used: ToolClient) => {
          // 这当口暂停、断开、换了新连接的，不改它的状态。
          if (s.client === used) {
            s.state = 'auth'; s.relogin = true;
            await shut(s);
            o.log({ type: 'mcp_server_needs_auth', server }); o.changed?.();
          }
          return { text: '这台连接器要重新连接', isError: true, unsent: true as const };
        };
        if (browser) delete input.effect;
        if (browser && READS.has(tool)) delete input.filename;
        if (tool === 'browser_file_upload' && bound?.files?.length) input.paths = bound.files;
        const call: Call = { approved: bound?.approved === true };
        const send = async (client: ToolClient) => {
          if (died(client)) throw new Error('Not connected'); // 和 SDK 自己发现断了时同一句，lost 按没发出去算。
          const { calls = [] } = s;
          const params = { name: tool, arguments: input, ...(_meta && { _meta }) };
          calls.push(call);
          try { return await (client instanceof StatelessMcpClient ? client.run(params, call) : client.callTool(params)) as CallToolResult; }
          finally { calls.splice(calls.indexOf(call), 1); }
        };
        const client = s.client;
        sent = true;
        const r = await send(client).catch(async (e: unknown) => {
          if (e instanceof UnauthorizedError || (refused(e) && canLogin(server, s.spec))) return needsAuth(client);
          // 自带的电脑和浏览器不在这里重连：断线后页面和焦点都变了，要重新观察。
          // 用 gh 登录的那台，gh 换过令牌以后旧的回 401：重连时会现要新的。
          const how = guard ? undefined : refused(e) && 'login' in s.spec && s.spec.login ? 'unsent' : lost(e);
          if (!how) throw e;
          const again = how === 'unsent' || harmless(s, tool);
          o.log({ type: 'mcp_server_lost', server, reason: reason(e) });
          await revive(server, s, client);
          if (s.state === 'auth') return { text: '这台连接器要重新连接', isError: true };
          if (!s.client) return { text: `这台连接器断了，重连没连上：${s.why ?? GONE}`, isError: true };
          if (!again) return { text: '调用当中连接断了，已经重新连上。这一步可能已经做了，先查清楚，别直接重做', isError: true, unknown: true };
          if (!s.tools.some((t) => t.info.name === tool)) return { text: '重连以后没有这个外部工具了', isError: true };
          const next = s.client;
          return send(next).catch((second: unknown) => { if (second instanceof UnauthorizedError) return needsAuth(next); throw second; });
        });
        if (!('content' in r)) return r as ToolOutcome;
        // 只有 Google 那几台的话里写清了要做什么，别家的把参数也带上。
        if (call.ask !== undefined) {
          const account = whose(server), ask = account ? `${account}：${call.ask}` : call.ask;
          return { text: '要主人点头，还没执行', isError: true, unsent: true, ask: client instanceof StatelessMcpClient ? ask : `${ask}\n${JSON.stringify(input)}` };
        }
        const withheld = r._meta && guard && builtins.get(server)?.seen?.(input, r._meta as Seen, (r.content as Part[]).flatMap(partText).join('\n'));
        if (withheld) return stop(withheld);
        const content = r.content as Part[];
        let text = inlineSnapshot(content.flatMap(partText).join('\n'));
        // 有的服务只在 structuredContent 里给结果，content 空着或只有图。
        if (!text.trim() && r.structuredContent) text = JSON.stringify(r.structuredContent, null, 2);
        if (signal?.aborted) return { text: '已投递，结果未知，禁止重放', isError: true, unknown: true };
        if (browser && r.isError) o.log({ type: 'mcp_browser_failed', server, tool, reason: text.slice(0, 300) });
        // 下面两种是 Playwright 当场退回，页面没动过。
        if (browser && r.isError && text.includes(`Tool "${tool}" does not handle the modal state`)) {
          sent = false; if (previous) pages.set(server, previous);
          return stop(`这一步没做，页面上有个框挡着：${text.split('### Modal state')[1]?.split('###')[0]?.trim() ?? ''}\n文件选择框就不带 paths 调一次 browser_file_upload 关掉`);
        }
        if (browser && r.isError && text.includes('The tool "browser_file_upload" can only be used when there is related modal state')) {
          sent = false; if (previous) pages.set(server, previous);
          // 要关的框本来就没开：不算错，往下照常补读一次页面，不然上一步失败以后一直认不得在哪页。
          if (!(input.paths as string[] | undefined)?.length) { r.isError = false; text = '网页上没有打开的文件选择框，不用关'; }
          else return stop('网页上没有打开的文件选择框，什么都没传。先点开上传按钮，再调一次');
        }
        if (tool === 'browser_find' && browser && r.isError && /Provide (either|only one)|Invalid regular expression|"maxResults" must/.test(text)) {
          sent = false;
          if (previous) pages.set(server, previous);
          if (approvedSite) landed.set(server, approvedSite);
          return stop(`没有搜，参数不对：${text}`);
        }
        if (tool === 'browser_file_upload' && browser && r.isError && text.includes('outside allowed roots')) {
          sent = false;
          if (previous) pages.set(server, previous);
          if (approvedSite) landed.set(server, approvedSite);
          return stop('没有上传：浏览器读不到这个位置的文件。选择框还开着，换个路径再传，或者不带 paths 调一次 browser_file_upload 关掉');
        }
        // 自己包的那层说清楚了为什么没做，照原话给；网页那边的报错可能带着不许看的内容。
        if (browser && r.isError) return stop(r._meta?.refused ? text : tool === 'browser_file_upload'
          ? '上传失败，有没有传上去要看页面。选择框可能还开着：先不带 paths 调一次 browser_file_upload 关掉，再 browser_snapshot'
          : '浏览器操作失败，当前页面未确认，请重新列出标签页');
        if (s.client && r.isError !== true) {
          const image = computer && content.find((c) => c.type === 'image');
          // 截图的第一行是 JSON，后面跟着图上认出来的字。
          if (image && !peek) {
            const { shot, size } = JSON.parse(text.split('\n')[0] as string) as { shot: string; size: string };
            s.shot = { app: String(input.to_app ?? input.app), id: shot, size, data: image.data as string };
          }
          if (browser && tool === 'browser_tabs') s.tabs = tabUrls(text);
          const pageOf = (s: string) => /^- Page URL: (.+)$/m.exec(s)?.[1] ?? (browser && /^- \d+: \(current\) \[.*?\]\(([^\s]+)\)$/m.exec(s)?.[1]);
          // 只读了一块的：Playwright 按最近一次快照认编号，补读整页，别处的旧编号才还能点。
          const part = browser && (tool === 'browser_find' || (tool === 'browser_snapshot' && (input.target ?? input.depth) !== undefined));
          // 闸门和编号检查用的那份，始终是整页。
          let full = text;
          let page = pageOf(text);
          // 填字、按键这些 Playwright 只回一句做了什么，不说落在哪页：补读一次，顺带把界面变化给模型；截图只补地址。
          if ((!page || part) && browser && tool !== 'browser_close') {
            const now = await s.client.callTool({ name: 'browser_snapshot', arguments: {}, ...(_meta && { _meta }) });
            const seen = inlineSnapshot((now.content as { text?: string }[]).map((c) => c.text ?? '').join('\n'));
            const read = page;
            page = now.isError ? undefined : pageOf(seen);
            if (!page) return stop('无法确认落点，请重新列出标签页');
            // 那一块读自另一个网站，下面只按现在这页判，不能一起给出去。
            if (read && URL.parse(read)?.host !== URL.parse(page)?.host) return stop('读的时候页面跳走了，重新 browser_snapshot');
            if (tool !== 'browser_take_screenshot') full = part ? seen : `${text}\n${seen}`;
          }
          if (page) {
            pages.set(server, page);
            if (bound?.within && !bound.within(URL.parse(page)?.hostname)) return stop(`页面跳到了 ${URL.parse(page)?.hostname ?? '别处'}，不在主人给这一单放开的网站里，内容已扣留`);
            const check = browser && page !== 'about:blank' && guard('browser_snapshot', {}, page, undefined);
            if (check && check.block) return stop(check.block);
            if (check && check.ask) {
              // 工人关选择框那一步说不出网站（at 是空的），上面的 within 已经对过落在哪。
              if (!(bound?.within && !at) && !(at?.ask && check.key === at.key) && check.key !== approvedSite)
                return stop(check.ask + '，页面内容已扣留，先申请读取');
              if (!bound?.within) landed.set(server, check.key);
            }
          }
          if (full.includes('[ref=') || full.includes('### Modal state')) snapshots.set(server, full);
          if (browser) {
            const who = turn ?? held.get(server)?.id;
            text = pageView({ text: part ? text : full, tool, part, save: (whole) => saveResult(o.dataDir, who ?? server, tool, dataBlock(`mcp:${server}`, whole)),
              ...(who !== undefined && shown?.who === who && { before: shown.text }) });
            if (who !== undefined && !part && hasPage(full)) given.set(server, { who, text: full });
            else if (shown && tool !== 'browser_close') given.set(server, shown);
          }
          if (server === 'browser' && page && googleRefused(page)) text = `${text}\n${GOOGLE_REFUSED}`;
        }
        if (computer && at && r.isError !== true) {
          for (const x of [at, at.also]) if (x?.always) opened.add(x.key);
          const last = at.also ?? at;
          if (last.ask) landed.set(server, last.key);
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
      forgetPage(server);
      return { note: `上一个用${builtin.label}的是「${last.name}」，界面停在它那里，先看清是不是你要的再动。` };
    },
    release: (id) => { for (const h of held.values()) if (h.id === id) h.free = true; },
    gate: (server, tool, args) => {
      const found = live.get(server)?.tools.find((t) => t.info.name === tool);
      if (!found) return null;
      if (found.off) return { block: '主人在设置里禁止了这个工具' };
      if (pushesCode(tool, args) && o.pushDenied?.()) return { block: PUSH_OFF };
      const { info } = found;
      // 截图过期的点击批了也点不成，别让主人白批一次。
      if (server === 'computer' && guardOf(server) && tool === 'click' && (args as { shot?: string }).shot !== live.get(server)?.shot?.id) return { block: '截图过期，先 screenshot' };
      const at = guardOf(server)?.(tool, args, pages.get(server), snapshots.get(server), live.get(server)?.tabs);
      const id = guardOf(server) && binding(server, tool, at, args);
      if (id && args && typeof args === 'object') Object.assign(args, { _yuanBinding: id });
      // 只是参数没写全：界面没动过，补上就能接着用这份快照。
      if (at?.block && at.again) return { block: at.block };
      if (at?.block) {
        forgetPage(server);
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
      const doors = [at, at?.also].flatMap((x) => (x?.ask !== undefined && x.key !== landed.get(server) && !(x.always && opened.has(x.key)) ? [x] : []));
      const enter = doors.length ? doors.map((x) => x.ask).join('；') : undefined;
      // 两处都要问的，一个「始终允许」说不清是哪处。
      const always = doors.length === 1 ? doors[0]?.always : undefined;
      const card = enter && builtins.get(server)?.card;
      const forced = at?.forced || effect === 'unsure' || live.get(server)?.spec.ask.includes(tool);
      return floor || enter ? { ...(at?.say && { say: at.say() }), ...(forced && { forced: true }), ...(floor && { floor }), ...(enter && { enter, ...(always && { always }) }), ...(card && { card }) } : null;
    },
    // 还在连的作废、当场关掉，不然连上之后没人关。不等它们跑完：对方的登录服务器不回话时能卡几分钟。
    close: async () => {
      closing = true; for (const id of files.keys()) unwatch(id);
      pending.clear();
      await sweep();
      for (const s of live.values()) clearTimeout(s.retry);
      await Promise.all([...live.values()].map((s) => s.client?.close()));
    },
    servers: () => [...live].map(([name, s]) => {
      const group = groupOf(name), row = group ?? name;
      const why = s.why ?? (s.state === 'auth' || s.denied ? missed.get(row) : undefined);
      // 整组登录回来、正在换令牌的那几秒：要登录的几家也是在连，不闪一下「需要登录」。
      const connecting = busy(name) || (s.state === 'auth' && busy(row));
      return { name, ...('builtin' in s.spec && { label: (builtins.get(name) as Builtin).label }), spec: s.spec, state: connecting ? 'connecting' : s.state,
        ...((s.state !== 'on' || s.denied) && waiting(row) && { pending: true as const }), ...(why && { why }), ...(s.denied && { denied: s.denied }),
        ...(group && oauthOf(s.spec) && { another: vacancy(seatOf(group).base) }), tools: s.tools };
    }),
    add: async (servers, app) => {
      const joined = await Promise.all(servers.map((s) => addOne(s, app)));
      // 一次加几台时不替主人开一排登录页：在列表里各自等他点。
      if (servers.length > 1) servers.forEach(({ name }, i) => { drop(name); delete joined[i]?.url; });
      return joined;
    },
    use: (server, spec) => start(joining, server, JSON.stringify(spec), async (still) => {
      clear(server);
      const old = live.get(server)?.spec;
      const next: ServerSpec = { ...spec, ask: old?.ask ?? [], block: old?.block ?? [], ...(old?.title && { title: old.title }) };
      try { await land(server, next, await open(server, next, INTERACTIVE_MS, still), still); return {}; } catch (e) {
        if (!still()) return {};
        const why = failed(server, e);
        miss(server, why);
        return { why };
      }
    }),
    connect: (id, by = {}) => start(joining, id, by.client && JSON.stringify(by.client), async (still) => {
      const row = groupOf(id) ?? id;
      clear(id);
      if (by.client) { drop(row); unwatch(row); clients.set(row, by.client); }
      // 后台正在连这一台：等它有结果，不连出两份。
      const back = reviving.get(id);
      if (back?.still()) await back.done;
      if (!still()) return {};
      const s = live.get(id);
      // 登录页开着时不去试要登录的那台，直接回同一页。
      if (s && !by.client && !s.relogin && !s.denied && !(s.state === 'auth' && waiting(row))) {
        if (s.state === 'on') return {};
        delete s.why;
        await reopen(id, s, INTERACTIVE_MS, still);
        if (!still()) return {};
        delete s.spec.off;
        save();
        if (s.why) return { why: s.why };
        // reopen 改过它了，类型还停在上面那句判断。
        if ((s.state as Live['state']) === 'on') { drop(id); return {}; }
      }
      // 令牌不行了才暂停的，点了连接就是要打开它：不先改掉，整组登录回来只会换凭据。
      if (s?.spec.off) { delete s.spec.off; s.state = 'auth'; save(); }
      const page = waiting(row);
      if (page && !by.client) {
        if (by.app) page.app = by.app;
        return { url: page.url };
      }
      drop(row); unwatch(row);
      if (members(row).length) {
        const client = clients.get(row);
        const go = (own: Still) => authorizeGroup(row, { ...by, ...(client && { client }) }, () => own() && still());
        return row === id ? go(still) : start(joining, row, undefined, go);
      }
      const r = await login(id, (s?.spec ?? { url: (entryOf(id) as OAuthEntry).url, headers: {}, ask: [], block: [] }) as RemoteServer, by, still);
      if (r.why) {
        miss(id, r.why);
        // 本来就没登录过、也没有登录页可去的：再点登录没用，算连不上。
        if (s && !oauthOf(s.spec)) s.state = 'failed';
      }
      return r;
    }),
    miss,
    file: async (id, { text, app } = {}) => {
      if (text !== undefined) return takeFile(id, text, app ?? files.get(id)?.app);
      // 下载来的文件看不出是给哪一行的：只留最后点的这一行在等。
      for (const row of files.keys()) unwatch(row);
      bump(id); drop(id); clear(id);
      const wait = { ...(app && { app }), stop: watchDownloads(join(o.env.HOME ?? homedir(), 'Downloads'), (found) => {
        // 停下时正在读的那一趟还会送来，不算。
        if (files.get(id) === wait) void takeFile(id, found, app).catch((e: unknown) => fileFailed(id, failed(id, e)));
      }, (why) => { unwatch(id); fileFailed(id, why); }) };
      files.set(id, wait);
      return undefined;
    },
    cancel: async (id) => {
      const row = groupOf(id) ?? id;
      bump(id, row, ...members(row).map((e) => e.id));
      unwatch(row); drop(row); clients.delete(row); clear(id);
    },
    disconnect: async (server) => {
      const s = live.get(server) as Live;
      bump(server, bg(server)); drop(server); clear(server);
      const closed = shut(s);
      s.state = 'off'; s.spec.off = true;
      // 下次连上是一台干净的浏览器，之前在哪一页、进过哪个站、归谁用都不算了。
      pages.delete(server); landed.delete(server); held.delete(server);
      save();
      await closed;
    },
    remove: async (server) => {
      const s = live.get(server) as Live;
      bump(server, bg(server)); drop(server); clear(server); clients.delete(server);
      // 正开着的整组登录页回来时不能把它又连上；同组别的几家照旧。
      for (const p of pending.values()) if ('members' in p) p.members = p.members.filter((m) => m.id !== server);
      const closed = shut(s);
      live.delete(server);
      save();
      await closed;
      // 暂停不动令牌，断开才把令牌和注册信息一起删。
      if (oauthOf(s.spec) || providers.has(server)) await forget(server);
    },
    setMode: (server, tools, mode) => {
      const s = live.get(server) as Live;
      const picked = s.tools.filter((t) => tools.includes(t.info.name));
      const without = (list: string[]) => list.filter((t) => !tools.includes(t));
      s.spec.block = [...without(s.spec.block), ...(mode === 'off' ? picked.map((t) => t.info.name) : [])];
      if (mode === 'direct') s.spec.ask = without(s.spec.ask);
      // 本来就要问的不记：记了就成了主人点名要亲自看，他在聊天里亲口说了也不认。
      if (mode === 'ask') s.spec.ask = [...s.spec.ask, ...picked.filter((t) => !s.spec.ask.includes(t.info.name) && !gateOf({ name: t.info.name, readOnly: t.readOnly, forced: false })).map((t) => t.info.name)];
      // 就地改目录里那一项：工人这一轮已经拿到的引用也跟着变，下一次调用就按新的判。
      for (const t of picked) {
        if (mode === 'off') t.off = true; else delete t.off;
        t.info.gate = gateOf({ name: t.info.name, readOnly: t.readOnly, forced: s.spec.ask.includes(t.info.name) });
      }
      save();
    },
    directory: () => {
      const rows: CatalogRow[] = [];
      const gh = findIn(agentDirs(o.env), 'gh') !== undefined && existsSync(join(o.env.HOME ?? '', '.config/gh/hosts.yml'));
      for (const entry of catalog) {
        const group = 'url' in entry ? entry.client?.group : undefined;
        if (group ? rows.some((r) => r.id === group.id) || !members(group.id).length : !entryOf(entry.id)) continue;
        const push = (id: string, more: Pick<CatalogRow, 'accountOf' | 'used'> = {}) => {
          const why = missed.get(id), s = live.get(id), entries = group ? rowEntries(id) : [entry];
          rows.push({ id, name: group?.name ?? entry.name, entries, ...more,
            pending: waiting(id) !== undefined, connecting: busy(id) || (group !== undefined && entries.some((e) => busy(e.id))), file: files.has(id),
            ready: clients.has(id) || (group ? joined(id).length > 0 : s !== undefined && oauthOf(s.spec)),
            quick: gh && 'login' in entry, ...(why && { why }) });
        };
        push(group?.id ?? entry.id);
        if (!group) continue;
        const has = accounts(group.id), next = vacancy(group.id);
        for (const row of has) if (row !== group.id) push(row, { accountOf: group.id, used: true });
        // 登录到一半把别的账号都断开了，这一行也还在：主人要能看见它、能取消。
        if (next !== group.id && (has.length || busy(next) || files.has(next) || waiting(next))) push(next, { accountOf: group.id });
      }
      return rows;
    },
    callbackUrl: o.callbackUrl,
    finish: async (state, { code, error, error_description }) => {
      const p = pending.get(state);
      pending.delete(state);
      if (!p || !fresh(p)) return { name: '', id: '', why: '授权已过期，请回到元重新连接' };
      const done = (why?: string) => ({ name: labelOf(p.name), id: p.name, ...(p.app && { app: p.app }), ...(why && { why }) });
      if (error !== undefined || !code) {
        const why = MISMATCH.test(`${error} ${error_description}`) ? OTHER_USER : error === 'access_denied' ? '已取消授权' : (error ?? '').slice(0, 160);
        miss(p.name, why);
        return done(why);
      }
      const { why } = await start(joining, p.name, state, async (still) => {
        clear(p.name);
        let why: string | undefined;
        try {
          if ('members' in p) why = await finishGroup(p, code, still);
          else {
            await auth(p.provider, { serverUrl: p.spec.url, authorizationCode: code });
            if (!(await land(p.name, p.spec, await open(p.name, p.spec, INTERACTIVE_MS, still, p.provider), still, p))) why = GONE;
          }
        } catch (e) {
          const bad = badClient(e) && ('members' in p || clientOf(p.name) !== undefined);
          const info = await p.provider.clientInformation();
          if (!still()) return { why: GONE };
          if (bad) clients.delete(p.name); else if (info) clients.set(p.name, info);
          why = failed(p.name, e, bad ? '客户端 ID 或密钥有误' : MISMATCH.test(rawOf(e)) ? OTHER_USER : undefined);
        }
        if (why !== undefined && why !== GONE) miss(p.name, why);
        return { ...(why !== undefined && { why }) };
      });
      return done(why);
    },
  };

  let servers: Record<string, ServerSpec> = {};
  if (existsSync(path)) {
    let raw: unknown;
    const text = readFileSync(path, 'utf8');
    // init 拷来的模板只有注释，js-yaml 读它会报「没有文档」：当没有服务，不然自带的也起不来。
    const blank = text.split(/[\r\n]/).every((l) => /^\s*(#.*)?$/.test(l));
    // 只记原因和行号：js-yaml 的报错带原文片段，里面可能有令牌。
    try { raw = blank ? {} : load(text) ?? {}; } catch (e) { o.log({ type: 'mcp_config_invalid', reason: (e as { reason?: string }).reason, line: (e as { mark?: { line: number } }).mark?.line }); return hub; }
    const parsed = file.safeParse(raw);
    if (!parsed.success) { o.log({ type: 'mcp_config_invalid', reason: parsed.error.message }); return hub; }
    servers = parsed.data.servers;
  }
  // 自带的文件里没提就按它自己的默认（多半是开），不为此写文件；主人贴过同名的就用主人的。
  for (const b of builtins.values()) servers[b.name] ??= { builtin: true, ask: [], block: [], ...(b.off && { off: true as const }) };
  for (const [server, spec] of Object.entries(servers)) {
    // 文件里记着自带的、这次却没给（测试、假核）：不起。
    if ('builtin' in spec && !builtins.has(server)) continue;
    live.set(server, { spec, state: spec.off ? 'off' : 'connecting', tools: [] });
  }
  const first = [...live].filter(([, s]) => !s.spec.off).map(([server, s]) => {
    const done = start(reviving, server, undefined, async (still) => {
      await reopen(server, s, STARTUP_MS, still);
      o.changed?.();
    });
    const last = before[server];
    if (last?.key !== keyOf(server, s.spec)) return { done, shown: done };
    const shown = usable(server, s.spec, last.listed, providerOf(server)).then(({ tools }) => {
      // 真连接先有了结果，以它为准。
      if (s.state === 'connecting' && !s.client) s.tools = tools;
      // 钥匙串读不出来：连接那边会撞上同一个错，由它记日志、标没连上，这里只等它。
    }).catch(() => done);
    return { done, shown };
  });
  hub.ready = Promise.all(first.map((f) => f.done)).then(() => undefined);
  hub.toolsReady = Promise.all(first.map((f) => f.shown)).then(() => undefined);
  return hub;
}
