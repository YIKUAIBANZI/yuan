// 子 agent 调模型的唯一出口：本票一个 unix socket，core 换上真地址和密钥再转出去，流式原样回传。
// 工人进程里只有占位 key，真 key 不出 core（工人 env 不带任何模型 key）。
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { pipeline, Readable } from 'node:stream';
import type { ModelSpec } from '../agent/model.ts';

// 这几个头不能原样转：认证由 core 换，长度和压缩由 fetch 重新处理。
const DROP = new Set(['host', 'authorization', 'x-api-key', 'content-length', 'connection', 'transfer-encoding', 'accept-encoding']);
const DROP_BACK = new Set(['content-length', 'content-encoding', 'transfer-encoding', 'connection']);

export type LlmPort = { socket: string; token: string; close: () => void };

export function upstreamUrl(spec: ModelSpec, path: string): URL | undefined {
  if (spec.fullUrl) return new URL(spec.baseUrl);
  // `//别的主机/…` 和绝对地址会让 new URL 换掉主机，真 key 就跟着发出去了。
  if (!path.startsWith('/') || path.startsWith('//')) return undefined;
  const base = new URL(spec.baseUrl); const prefix = base.pathname.replace(/\/$/, '');
  const target = new URL(path, base.origin);
  if (target.origin !== base.origin) return undefined;
  return target.pathname === prefix || target.pathname.startsWith(`${prefix}/`) ? target : undefined;
}

export async function openLlmPort(socket: string, spec: ModelSpec, apiKey: string, failed: (error: unknown) => void = () => {}): Promise<LlmPort> {
  const token = randomBytes(32).toString('hex');
  const auth: Record<string, string> = spec.api === 'anthropic-messages' ? { 'x-api-key': apiKey } : { authorization: `Bearer ${apiKey}` };
  const serve = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.headers['x-yuan-token'] !== token) { res.writeHead(401).end(); return; }
    const target = upstreamUrl(spec, req.url ?? '/');
    if (!target) { res.writeHead(400).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = Object.fromEntries(Object.entries(req.headers).filter(([k, v]) => !DROP.has(k) && k !== 'x-yuan-token' && typeof v === 'string')) as Record<string, string>;
    const abort = new AbortController(); res.on('close', () => abort.abort());
    const up = await fetch(target, { method: req.method ?? 'POST', headers: { ...headers, ...auth }, ...(chunks.length && { body: Buffer.concat(chunks) }), signal: abort.signal });
    res.writeHead(up.status, Object.fromEntries([...up.headers].filter(([k]) => !DROP_BACK.has(k))));
    // 工人中途断开会 abort 上游，流随即报错；.pipe 不接这个错，没人听就把整个 core 带崩。对面已经走了，错误不用再处理。
    if (up.body) pipeline(Readable.fromWeb(up.body as import('node:stream/web').ReadableStream), res, () => {}); else res.end();
  };
  const server = createServer((req, res) => void serve(req, res).catch((error: unknown) => { failed(error); if (!res.headersSent) res.writeHead(502); res.end(); }));
  // 上一轮崩掉留下的 socket 文件会让 listen 报 EADDRINUSE。
  rmSync(socket, { force: true });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
  return { socket, token, close: () => { server.close(); server.closeAllConnections(); rmSync(socket, { force: true }); } };
}
