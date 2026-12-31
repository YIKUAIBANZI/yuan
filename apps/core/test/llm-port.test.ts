// 模型出口：工人流式中途断开不能带崩 core；token 不对拒绝。
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openLlmPort, upstreamUrl, type LlmPort } from '../src/workers/llm-port.ts';
import { platform } from '../src/platform/index.ts';

const CHUNKS = 20;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

let upstream: Server; let port: LlmPort; let dir: string;

beforeEach(async () => {
  upstream = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    let n = 0;
    const timer = setInterval(() => {
      res.write(`data: ${n}\n\n`);
      if (++n === CHUNKS) { clearInterval(timer); res.end(); }
    }, 50);
    res.on('close', () => clearInterval(timer));
  });
  await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r));
  const { port: up } = upstream.address() as AddressInfo;
  dir = mkdtempSync(join(tmpdir(), 'llm-port-'));
  port = await openLlmPort(platform.ipc.path(dir, 'llm'), { provider: 'fake', api: 'openai-completions', baseUrl: `http://127.0.0.1:${up}/v1`, model: 'm' }, 'real-key');
});

afterEach(() => {
  port.close(); upstream.closeAllConnections(); upstream.close();
  rmSync(dir, { recursive: true, force: true });
});

const post = (token: string) => request({ socketPath: port.socket, path: '/v1/chat/completions', method: 'POST', headers: { 'x-yuan-token': token } });

describe('llm-port', () => {
  it('工人流式中途断开：core 不崩，同一个口还能完整跑下一个请求', async () => {
    const crashes: unknown[] = [];
    const onCrash = (e: unknown) => crashes.push(e);
    process.on('uncaughtException', onCrash);
    try {
      await new Promise<void>(resolve => {
        const req = post(port.token);
        req.on('response', res => res.once('data', () => { req.destroy(); resolve(); }));
        req.on('error', () => {});
        req.end('{}');
      });
      await sleep(300);
      expect(crashes).toEqual([]);

      const body = await new Promise<string>((resolve, reject) => {
        const req = post(port.token);
        req.on('response', res => { let s = ''; res.on('data', d => { s += d; }); res.on('end', () => resolve(s)); });
        req.on('error', reject);
        req.end('{}');
      });
      expect(body.match(/^data: /gm)).toHaveLength(CHUNKS);
    } finally {
      process.off('uncaughtException', onCrash);
    }
  });

  it('token 不对返回 401', async () => {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = post('wrong');
      req.on('response', res => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject);
      req.end('{}');
    });
    expect(status).toBe(401);
  });

  it('upstreamUrl：请求目标不能把主机换掉，正常路径照旧', () => {
    const spec = { provider: 'fake', api: 'openai-completions' as const, baseUrl: 'https://api.example.com/v1', model: 'm' };
    expect(upstreamUrl(spec, '/v1/chat/completions')?.href).toBe('https://api.example.com/v1/chat/completions');
    expect(upstreamUrl(spec, '//evil.example/v1/chat/completions')).toBeUndefined();
    expect(upstreamUrl(spec, 'http://evil.example/v1/chat/completions')).toBeUndefined();
  });

  it('请求目标是 //别的主机/…：回 400，假攻击者收不到任何请求', async () => {
    const hits: Record<string, unknown>[] = [];
    const evil = createServer((req, res) => { hits.push(req.headers); req.resume(); res.writeHead(200).end('{}'); });
    await new Promise<void>(r => evil.listen(0, '127.0.0.1', r));
    try {
      const { port: evilPort } = evil.address() as AddressInfo;
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const req = request({ socketPath: port.socket, path: `//127.0.0.1:${evilPort}/v1/x`, method: 'POST', headers: { 'x-yuan-token': port.token } });
        req.on('response', res => { res.resume(); resolve(res.statusCode); });
        req.on('error', reject);
        req.end('{}');
      });
      expect(hits).toEqual([]);
      expect(status).toBe(400);
    } finally { evil.closeAllConnections(); evil.close(); }
  });
});
