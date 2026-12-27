// pi 加载的扩展：把元的工具注册成 pi 的工具，调用转发到 core 的本机工具端点（tool-port.ts）。
// 不走 pi 自带 MCP：它只认 ~/.pi/agent/mcp.json，开了会连上主人自己配的服务器。
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

type Spec = { name: string; description: string; inputSchema: unknown };
type CallResult = { content: { type: string; text?: string; data?: string; mimeType?: string }[]; isError: boolean };
type Schema = Parameters<ExtensionAPI['registerTool']>[0]['parameters'];

const url = process.env.YUAN_TOOLS_URL ?? '';
const token = process.env.YUAN_TOOLS_TOKEN ?? '';
let next = 0;

async function rpc<T>(method: string, params: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++next, method, params }), ...(signal && { signal }) });
  const body = await res.json() as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(body.error.message);
  return body.result as T;
}

export default async function yuanTools(pi: ExtensionAPI): Promise<void> {
  const { tools } = await rpc<{ tools: Spec[] }>('tools/list', {});
  for (const spec of tools) pi.registerTool({ name: spec.name, label: spec.name, description: spec.description,
    parameters: spec.inputSchema as Schema,
    async execute(_id, params, signal) {
      const r = await rpc<CallResult>('tools/call', { name: spec.name, arguments: params }, signal);
      const text = r.content.flatMap((c) => c.text ? [c.text] : []).join('\n');
      // pi 只把抛出的错当失败的工具结果。
      if (r.isError) throw new Error(text);
      // 截图这类结果的图原样给 pi，它的模型才看得见。
      const images = r.content.flatMap((c) => (c.type === 'image' && c.data && c.mimeType ? [{ type: 'image' as const, data: c.data, mimeType: c.mimeType }] : []));
      return { content: [{ type: 'text', text }, ...images], details: undefined };
    } });
}
