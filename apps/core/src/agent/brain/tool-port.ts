// 元的工具给外部 agent 的入口：本机 HTTP MCP 端点。只听 127.0.0.1、随机端口、每次起 core 换一个令牌；路径是渠道名。
// 给了 socket 就改听这个 unix socket、不听 TCP：工人在沙盒里连不了本机端口，只能按路径放开单个 socket。
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { YuanTool } from '../types.ts';
import { toolSpecs } from './cli.ts';

/** unsent：确定没有投递出去，重做不会做成两次；没有这一项的失败都当不知道做没做成。 */
/** unsent：肯定没执行。unknown：发出去了，没拿到结果。ask：服务要主人确认这一步，这是它问的那句；批了带 approved 再调一次。 */
export type ToolOutcome = { text: string; isError: boolean; images?: { data: string; mimeType: string }[]; unsent?: true; unknown?: true; ask?: string };
export type ToolPortOptions = {
  tools(channel: string): Pick<YuanTool, 'name' | 'description' | 'parameters'>[];
  call(channel: string, name: string, args: unknown): Promise<ToolOutcome>;
  failed(error: unknown): void;
};
type Rpc = { id?: string | number; method?: string; params?: { protocolVersion?: string; name?: string; arguments?: unknown } };

export class ToolPort {
  readonly token = randomBytes(32).toString('hex');
  private readonly o: ToolPortOptions;
  private http?: Server;
  private base?: Promise<string>;
  private readonly socket?: string;
  constructor(options: ToolPortOptions, at: { socket?: string } = {}) { this.o = options; this.socket = at.socket; }

  async url(channel: string): Promise<string> { return `${await this.listen()}/${encodeURIComponent(channel)}`; }
  async ready(): Promise<void> { await this.listen(); }
  private listen(): Promise<string> {
    return this.base ??= new Promise((resolve, reject) => {
      const server = createServer((req, res) => void this.serve(req, res).catch((error: unknown) => { this.o.failed(error); if (!res.headersSent) res.writeHead(400); res.end(); }));
      this.http = server;
      server.once('error', reject);
      const socket = this.socket;
      // 上一轮崩掉留下的 socket 文件会让 listen 报 EADDRINUSE。
      if (socket) { rmSync(socket, { force: true }); server.listen(socket, () => resolve('http://localhost')); }
      else server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
    });
  }
  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.authorization !== `Bearer ${this.token}`) { res.writeHead(401).end(); return; }
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    const channel = decodeURIComponent((req.url ?? '/').slice(1));
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Rpc;
    if (msg.id === undefined) { res.writeHead(202).end(); return; }
    let result: unknown; let error: unknown;
    if (msg.method === 'initialize') result = { protocolVersion: msg.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'yuan', version: '1' } };
    else if (msg.method === 'tools/list') result = { tools: toolSpecs(this.o.tools(channel)) };
    else if (msg.method === 'tools/call') {
      // 有的 agent 把服务器名前缀带进工具名。
      const outcome = await this.o.call(channel, (msg.params?.name ?? '').replace(/^mcp__yuan__/, ''), msg.params?.arguments);
      const images = (outcome.images ?? []).map((i) => ({ type: 'image', data: i.data, mimeType: i.mimeType }));
      result = { content: [{ type: 'text', text: outcome.text }, ...images], isError: outcome.isError };
    } else error = { code: -32601, message: '未知方法' };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...(error ? { error } : { result }) }));
  }

  close(): void {
    this.http?.close();
    // 工人那头的长连接一起断掉，这一轮收工后不能再调。
    if (this.socket) { this.http?.closeAllConnections(); rmSync(this.socket, { force: true }); }
    this.http = undefined; this.base = undefined;
  }
}
