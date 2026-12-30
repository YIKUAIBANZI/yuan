// SDK 1.x 的 Client 只会旧 initialize；Google Workspace 已用 2026-07-28 的逐请求能力和表单续交。
// 复用 SDK 的 HTTP/SSE、OAuth、RPC 配对和超时。
import { StreamableHTTPClientTransport, type StreamableHTTPClientTransportOptions } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Protocol, type RequestOptions } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { CallToolResultSchema, ElicitRequestSchema, ListToolsResultSchema, ResultSchema,
  type CallToolRequest, type ElicitRequestFormParams, type ElicitResult, type Notification, type Request, type Result } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

const VERSION = '2026-07-28';
const META = {
  'io.modelcontextprotocol/protocolVersion': VERSION,
  'io.modelcontextprotocol/clientInfo': { name: 'yuan', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': { elicitation: { form: {} } },
};
const inputRequired = z.object({
  resultType: z.literal('input_required'), requestState: z.string(),
  inputRequests: z.record(z.string(), ElicitRequestSchema),
});
const toolResult = z.union([inputRequired, CallToolResultSchema.extend({ resultType: z.literal('complete') })]);

/** 一次调用：主人批过这一步没有；ask 是服务要确认、主人还没批时它问的那句。 */
export type Call = { approved: boolean; ask?: string };
type Confirm = (params: ElicitRequestFormParams, call: Call) => ElicitResult;

/** 只切换目录里这四家已明确采用无状态协议的服务；普通 HTTP、SSE 和 stdio 仍用 SDK Client。 */
export const workspaceMcp = (url: URL) => url.protocol === 'https:' && /^(gmail|calendar|drive|docs)mcp\.googleapis\.com$/.test(url.hostname);

// SDK 1.x 不生成 2026 版路由头；每次由这一笔请求取值，不能放在共享可变请求头里（工具可并行调用）。
export function statelessTransport(url: URL, options: StreamableHTTPClientTransportOptions) {
  const fetch = options.fetch ?? globalThis.fetch;
  return new StreamableHTTPClientTransport(url, { ...options, fetch: (input, init) => {
    // OAuth 发现、换令牌也走此 fetch；只为 MCP 端点的 RPC 加路由头。
    if (new URL(input instanceof Request ? input.url : input).href !== url.href || typeof init?.body !== 'string') return fetch(input, init);
    const rpc = JSON.parse(init.body) as Request;
    const headers = new Headers(init.headers);
    // 确认那句话按这个给中文，原样上卡。
    headers.set('Accept-Language', 'zh-CN');
    headers.set('Mcp-Method', rpc.method);
    if (rpc.method === 'tools/call') headers.set('Mcp-Name', rpc.params?.name as string);
    else headers.delete('Mcp-Name');
    return fetch(input, { ...init, headers });
  } });
}

export class StatelessMcpClient extends Protocol<Request, Notification, Result> {
  private readonly confirm: Confirm;
  constructor(confirm: Confirm) { super(); this.confirm = confirm; }

  override async connect(transport: StreamableHTTPClientTransport, options?: RequestOptions) {
    transport.setProtocolVersion(VERSION);
    await super.connect(transport);
    await this.request({ method: 'server/discover', params: { _meta: META } }, ResultSchema, options);
  }

  listTools(params = {}, options?: RequestOptions) {
    return this.request({ method: 'tools/list', params: { ...params, _meta: META } }, ListToolsResultSchema, options);
  }

  callTool(params: CallToolRequest['params']) { return this.run(params, { approved: false }); }

  async run(params: CallToolRequest['params'], step: Call) {
    const call = (extra: object = {}) => this.request({ method: 'tools/call', params: { ...params, _meta: META, ...extra } }, toolResult);
    const first = await call();
    if (first.resultType === 'complete') return first;
    const inputResponses = Object.fromEntries(Object.entries(first.inputRequests).map(([key, request]) => [key,
      request.params.mode === 'url' ? { action: 'decline' as const } : this.confirm(request.params, step),
    ]));
    // 主人还没批：不续交，服务那边这一步就没做。批了再从头调一次。
    if (step.ask !== undefined) return { content: [], isError: true };
    // 这是服务明确暂停执行后的协议续交，不对 HTTP/工具错误重试；参数和绑定状态不变，不缓存批准。
    const result = await call({ requestState: first.requestState, inputResponses });
    if (result.resultType === 'input_required') throw new Error('服务再次要求确认，未继续执行；请检查确认状态与参数绑定');
    return result;
  }

  protected assertCapabilityForMethod(method: string) {
    if (!['server/discover', 'tools/list', 'tools/call'].includes(method)) throw new Error(`无状态 MCP 不支持 ${method}`);
  }
  protected assertNotificationCapability(method: string) {
    if (method !== 'notifications/cancelled') throw new Error(`无状态 MCP 不支持 ${method}`);
  }
  protected assertRequestHandlerCapability(method: string) {
    if (method !== 'ping') throw new Error(`无状态 MCP 不支持反向请求 ${method}`);
  }
  protected assertTaskCapability() { throw new Error('无状态 MCP 不支持 task'); }
  protected assertTaskHandlerCapability() { throw new Error('无状态 MCP 不支持 task'); }
}
