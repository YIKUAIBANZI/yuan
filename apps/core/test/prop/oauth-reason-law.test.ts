import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createCore } from '../../src/start.ts';
import { testConfig } from '../helpers.ts';
import { bootMcp, mcpData } from '../mcp-settings-rig.ts';
import { forAll, type Draw } from './kit.ts';

const NativeResponse = globalThis.Response;
const cleanups: (() => unknown)[] = [];
let reply = { status: 500, body: '', type: 'text/plain' };
let base = '';

beforeAll(async () => {
  // 默认换掉全局 Response 的是 core 起看板那一步，所以要真起一个。
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-oauth-law-'));
  testConfig(dataDir, 'http://127.0.0.1:1');
  const core = await createCore({ dataDir, env: { YUAN_TEST_KEY: 'k', PATH: process.env.PATH, HOME: dataDir }, port: 0, output: () => {} });
  cleanups.push(() => core.close());
  const server = createServer((req, res) => {
    const json = (body: object) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url?.startsWith('/.well-known/oauth-protected-resource')) return json({ resource: `${base}/mcp`, authorization_servers: [base] });
    if (req.url?.startsWith('/.well-known/oauth-authorization-server')) return json({ issuer: base, authorization_endpoint: `${base}/a`, token_endpoint: `${base}/t`, registration_endpoint: `${base}/r`, response_types_supported: ['code'], code_challenge_methods_supported: ['S256'] });
    if (req.url === '/r') { res.writeHead(reply.status, { 'content-type': reply.type }); res.end(reply.body); return; }
    res.writeHead(401, { 'WWW-Authenticate': `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` }); res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { for (const c of cleanups.reverse()) await c(); });

type Kind = 'json' | 'code' | 'html' | 'empty' | 'text';
type Answer = { status: number; kind: Kind; code: string; said: string };
const answers = (statuses: readonly number[], kinds: readonly Kind[]) => (d: Draw): Answer => ({ status: d.pick(statuses), kind: d.pick(kinds),
  code: d.pick(['invalid_client_metadata', 'server_error', 'temporarily_unavailable']), said: d.pick(['quota used up', '名额满了', 'maintenance window']) });

async function connect({ status, kind, code, said }: Answer) {
  reply = { status, type: kind === 'json' || kind === 'code' ? 'application/json' : kind === 'html' ? 'text/html' : 'text/plain',
    body: kind === 'json' ? JSON.stringify({ error: code, error_description: said }) : kind === 'code' ? JSON.stringify({ error: code }) : kind === 'html' ? '<html><body>oops</body></html>' : kind === 'text' ? 'temporarily down' : '' };
  const c = await bootMcp(cleanups, mcpData());
  const r = await c.req('POST', '', { text: `${base}/mcp` });
  await c.hub.close();
  return { shown: r.body.error ?? r.body.failed?.[0]?.why ?? '', logs: JSON.stringify(c.logs) };
}

it('登录那几步对方回什么错都读得出来：日志里有对方的话，看到的原因不是对象名，全局 Response 还是原生的', async () => {
  const seen = { json: 0, other: 0, refused: 0 };
  await forAll(answers([400, 401, 403, 404, 429, 500, 502, 503], ['json', 'code', 'html', 'empty', 'text']), async (a) => {
    const { shown, logs } = await connect(a);
    expect(globalThis.Response).toBe(NativeResponse);
    expect(shown + logs).not.toContain('[object');
    if (a.kind === 'json') { expect(logs).toContain(a.said); seen.json++; }
    if (a.kind === 'code') expect(logs).toContain(a.code);
    if (a.status < 500) { expect(shown).toBe('该服务只接受已登记的应用'); seen.refused++; }
    else if (a.kind !== 'json' && a.kind !== 'code') { expect(shown).toBe(`对方服务出错（HTTP ${a.status}）`); seen.other++; }
  }, { runs: 40 });
  expect(seen.json).toBeGreaterThan(3);
  expect(seen.other).toBeGreaterThan(3);
  expect(seen.refused).toBeGreaterThan(3);
});

// 现行缺陷：5xx 带规范的 OAuth 错误体，被说成「只接受已登记的应用」。
it.fails('对方 5xx 带 JSON 错误体时原因要带状态码或对方的话（反例：500 server_error 被说成只接受已登记的应用）', async () => {
  await forAll(answers([500, 502, 503], ['json', 'code']), async (a) => {
    const { shown } = await connect(a);
    expect([a.said, a.code, `HTTP ${a.status}`].some((part) => shown.includes(part))).toBe(true);
  }, { runs: 4 });
});
