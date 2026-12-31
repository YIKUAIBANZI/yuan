import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { dump } from 'js-yaml';
import { expect, it } from 'vitest';
import type { McpResponse } from '@yuan/shared';
import { openMcp } from '../src/agent/mcp.ts';
import type { ToolEnv } from '../src/agent/types.ts';
import type { BlobStore } from '../src/secrets.ts';
import { createCore } from '../src/start.ts';
import { yuanFixture } from './agent-helpers.ts';
import { startFakeBearerMcp } from './fakes/fake-bearer-mcp.ts';
import { startFakeLLM } from './fakes/fake-llm.ts';
import { boardClient, present, testConfig, waitFor } from './helpers.ts';

const slow = fileURLToPath(new URL('./fakes/fake-slow-mcp.ts', import.meta.url));
const yaml = (gate: string, ...more: string[]) => dump({ servers: { fake: { command: process.execPath, args: [slow, gate, ...more] } } });

it('外部工具还没连上，看板已经能打开；这时说的话等工具到齐才答，不少带', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-slow-tools-'));
  const gate = join(dataDir, 'gate');
  const llm = await startFakeLLM();
  testConfig(dataDir, llm.baseUrl);
  writeFileSync(join(dataDir, 'config/mcp.yaml'), yaml(gate));
  let port = 0;
  const starting = createCore({ dataDir, env: { YUAN_TEST_KEY: 'k', PATH: process.env.PATH, HOME: dataDir }, port: 0, output: (text) => { port ||= Number(/:(\d+)（绑定/.exec(text)?.[1] ?? 0); } });
  try {
    await waitFor(() => port > 0);
    const client = await boardClient(dataDir, port);
    expect((await client('/api/bootstrap')).status).toBe(200);
    const state = async () => ((await (await client('/api/settings/mcp')).json()) as McpResponse).servers[0]?.state;
    expect(await state()).toBe('connecting');
    expect((await client('/api/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '你好' }) })).ok).toBe(true);
    await waitFor(async () => (await (await client('/api/agent/status')).json() as { turn_id: string | null }).turn_id !== null);
    expect(llm.requests).toHaveLength(0);
    writeFileSync(gate, '');
    await starting;
    expect(await state()).toBe('on');
    await waitFor(() => llm.requests.length > 0);
    expect(JSON.stringify(llm.requests[0])).toContain('mcp__fake__echo');
  } finally { writeFileSync(gate, ''); await (await starting).close(); await llm.close(); rmSync(dataDir, { recursive: true, force: true }); }
});

it('等工具的时候点停，马上停', async () => {
  const f = yuanFixture({ toolsReady: () => new Promise(() => undefined) });
  f.say('你好');
  await waitFor(() => f.turns().some((t) => t.status === 'running'));
  expect(await f.yuan.stop('web')).toBe('stopped');
  expect(f.fake.requests).toHaveLength(0);
});

it('还在连的时候关掉它，连上以后不会自己又开', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-slow-off-'));
  const gate = join(dataDir, 'gate');
  testConfig(dataDir, 'http://127.0.0.1:1');
  writeFileSync(join(dataDir, 'config/mcp.yaml'), yaml(gate));
  const hub = openMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => undefined, approve: async () => ({ allow: false, reason: '' }) });
  try {
    expect(hub.servers()[0]?.state).toBe('connecting');
    const off = hub.disconnect('fake');
    writeFileSync(gate, '');
    await off;
    expect(hub.servers()[0]).toMatchObject({ state: 'off', tools: [] });
  } finally { writeFileSync(gate, ''); await hub.close(); rmSync(dataDir, { recursive: true, force: true }); }
});

// 起一个 core；外部工具没放行时 createCore 不返回，端口从输出里拿。
async function boot(dataDir: string) {
  let port = 0;
  const starting = createCore({ dataDir, env: { YUAN_TEST_KEY: 'k', PATH: process.env.PATH, HOME: dataDir }, port: 0, output: (text) => { port ||= Number(/:(\d+)（绑定/.exec(text)?.[1] ?? 0); } });
  await waitFor(() => port > 0);
  const client = await boardClient(dataDir, port);
  return {
    starting,
    server: async () => ((await (await client('/api/settings/mcp')).json()) as McpResponse).servers[0],
    turn: async () => (await (await client('/api/agent/status')).json() as { turn_id: string | null }).turn_id,
    say: async (text: string) => expect((await client('/api/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) })).ok).toBe(true),
    close: async () => (await starting).close(),
  };
}

// 连上过一次、关掉、把闸门收回：下次启动时这台要一直连到放行为止。
async function startedOnce() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-slow-again-'));
  const gate = join(dataDir, 'gate');
  const llm = await startFakeLLM();
  testConfig(dataDir, llm.baseUrl);
  writeFileSync(join(dataDir, 'config/mcp.yaml'), yaml(gate));
  writeFileSync(gate, '');
  const first = await boot(dataDir);
  await first.close();
  rmSync(gate);
  const done = async () => { await llm.close(); rmSync(dataDir, { recursive: true, force: true }); };
  return { dataDir, gate, llm, done };
}

it('重启后外部工具还在连，说话马上有人接，工具照上次的清单带着；这时调它，等连上才真的执行', async () => {
  const f = await startedOnce();
  const core = await boot(f.dataDir);
  try {
    f.llm.plan.push({ toolCalls: [{ name: 'mcp__fake__echo', arguments: { text: '等到了' } }] }, { text: '好了' });
    await core.say('用一下外部工具');
    await waitFor(() => f.llm.requests.length > 0, 5_000);
    expect(f.llm.requests[0]?.body).toContain('mcp__fake__echo');
    expect((await core.server())?.state).toBe('connecting');
    await sleep(500);
    expect(f.llm.requests).toHaveLength(1);
    writeFileSync(f.gate, '');
    await waitFor(() => f.llm.requests.length > 1);
    expect(f.llm.requests[1]?.body).toContain('echo: 等到了');
  } finally { writeFileSync(f.gate, ''); await core.close(); await f.done(); }
});

it('这台的启动参数换了，不照旧清单：等它连上才答', async () => {
  const f = await startedOnce();
  writeFileSync(join(f.dataDir, 'config/mcp.yaml'), yaml(f.gate, '换过的参数'));
  const core = await boot(f.dataDir);
  try {
    await core.say('你好');
    await waitFor(async () => await core.turn() !== null);
    await sleep(500);
    expect(f.llm.requests).toHaveLength(0);
    writeFileSync(f.gate, '');
    await waitFor(() => f.llm.requests.length > 0);
    expect(f.llm.requests[0]?.body).toContain('mcp__fake__echo');
  } finally { writeFileSync(f.gate, ''); await core.close(); await f.done(); }
});

const turnEnv = { config: { agent: { name: '元' } }, turn: { who: { of: 'main', name: '主对话' }, turnId: 'turn-1', threadId: 'th', via: 'web', signal: new AbortController().signal } } as unknown as ToolEnv;
const noSecrets: BlobStore = { get: async () => undefined, set: async () => undefined, delete: async () => undefined };
const open = (dataDir: string, secrets = noSecrets) => openMcp({ secrets, callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => undefined, approve: async () => ({ allow: false, reason: '' }) });
const mcpDir = (config: string) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-slow-hub-'));
  mkdirSync(join(dataDir, 'config'));
  mkdirSync(join(dataDir, 'run'));
  writeFileSync(join(dataDir, 'config/mcp.yaml'), config);
  return dataDir;
};

it('照旧清单带着的那台这次起不来：等着的调用带着原因失败，工具从清单里拿掉', async () => {
  const gate = join(mkdtempSync(join(tmpdir(), 'yuan-slow-gate-')), 'gate');
  const dataDir = mcpDir(yaml(gate));
  writeFileSync(gate, '');
  const first = open(dataDir);
  await first.ready;
  await first.close();
  rmSync(gate);
  const hub = open(dataDir);
  try {
    await hub.toolsReady;
    const echo = hub.tools(turnEnv).find((t) => t.name === 'mcp__fake__echo');
    expect(echo).toBeDefined();
    const calling = present(echo).execute('1' as never, { text: '在吗' } as never, undefined as never) as Promise<{ content: { text: string }[] }>;
    writeFileSync(gate, 'die');
    const out = (await calling).content[0]?.text;
    await hub.ready;
    const why = hub.servers()[0]?.why;
    expect(why).toBeTruthy();
    expect(out).toContain(why);
    expect(hub.servers()[0]?.tools).toEqual([]);
    expect(hub.tools(turnEnv)).toEqual([]);
  } finally { writeFileSync(gate, 'die'); await hub.close(); rmSync(dataDir, { recursive: true, force: true }); }
});

it('存下来的工具清单里没有服务的令牌', async () => {
  const remote = await startFakeBearerMcp('tok-header-5f3a9c');
  const fast = fileURLToPath(new URL('./fakes/fake-mcp-server.ts', import.meta.url));
  const dataDir = mcpDir(dump({ servers: {
    local: { command: process.execPath, args: [fast], env: { LOCAL_TOKEN: 'fake-env-8b1d2e' } },
    far: { url: remote.url, headers: { Authorization: `Bearer ${remote.key}` } },
  } }));
  const hub = open(dataDir);
  try {
    await hub.ready;
    await hub.close();
    const saved = readFileSync(join(dataDir, 'run/mcp-tools.json'), 'utf8');
    expect(saved).toContain('echo');
    expect(saved).toContain('whoami');
    expect(saved).not.toContain('fake-env-8b1d2e');
    expect(saved).not.toContain(remote.key);
  } finally { await remote.close(); rmSync(dataDir, { recursive: true, force: true }); }
});

it('照旧清单开工、调用还在等连接时主人点停：马上回「已停止」，不等连上', async () => {
  const gate = join(mkdtempSync(join(tmpdir(), 'yuan-slow-gate-')), 'gate');
  const dataDir = mcpDir(yaml(gate));
  writeFileSync(gate, '');
  const first = open(dataDir);
  await first.ready;
  await first.close();
  rmSync(gate);
  const hub = open(dataDir);
  try {
    await hub.toolsReady;
    const stopping = new AbortController();
    const echo = present(hub.tools({ ...turnEnv, turn: { ...turnEnv.turn, signal: stopping.signal } }).find((t) => t.name === 'mcp__fake__echo'));
    const calling = echo.execute('1' as never, { text: '在吗' } as never, undefined as never) as Promise<{ content: { text: string }[] }>;
    await sleep(100);
    stopping.abort();
    const out = await Promise.race([calling.then((r) => r.content[0]?.text), sleep(3_000, '还挂着')]);
    expect(out).toContain('已停止');
    expect(hub.servers()[0]?.state).toBe('connecting');
  } finally { writeFileSync(gate, ''); await hub.close(); rmSync(dataDir, { recursive: true, force: true }); }
});

it('照旧清单带着的那台这次要重新登录：等着的调用回「没有执行」并说要重新连', async () => {
  const remote = await startFakeBearerMcp('k');
  // 挡在前面的一层：第一次替它带上钥匙；之后扣住请求，放行就回 401。
  let locked = false;
  let release = () => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  const front = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    if (locked) { await released; res.writeHead(401).end(); return; }
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${remote.key}` };
    const r = await fetch(remote.url, { method: 'POST', headers, body: Buffer.concat(chunks).toString() });
    res.writeHead(r.status, { 'content-type': r.headers.get('content-type') ?? 'application/json' }).end(await r.text());
  });
  front.listen(0, '127.0.0.1');
  await once(front, 'listening');
  const dataDir = mcpDir(dump({ servers: { far: { url: `http://127.0.0.1:${(front.address() as AddressInfo).port}/mcp` } } }));
  const first = open(dataDir);
  await first.ready;
  await first.close();
  locked = true;
  const hub = open(dataDir);
  try {
    await hub.toolsReady;
    const whoami = present(hub.tools(turnEnv).find((t) => t.name === 'mcp__far__whoami'));
    const calling = whoami.execute('1' as never, {} as never, undefined as never) as Promise<{ content: { text: string }[] }>;
    release();
    const out = (await calling).content[0]?.text;
    expect(hub.servers()[0]?.state).toBe('auth');
    expect(out).toContain('没有执行');
    expect(out).toContain('重新');
  } finally { release(); await hub.close(); front.closeAllConnections(); front.close(); await remote.close(); rmSync(dataDir, { recursive: true, force: true }); }
});

it('重启时读钥匙串失败：工具清单照样就绪，这台标成没连上，不冒出没人接的错', async () => {
  const remote = await startFakeBearerMcp('k');
  const dataDir = mcpDir(dump({ servers: { far: { url: remote.url, oauth: true } } }));
  const signedIn: BlobStore = { ...noSecrets, get: async () => JSON.stringify({ tokens: { access_token: remote.key, token_type: 'Bearer' } }) };
  const first = open(dataDir, signedIn);
  await first.ready;
  expect(first.servers()[0]?.state).toBe('on');
  await first.close();
  const loose: unknown[] = [];
  const catchLoose = (e: unknown) => { loose.push(e); };
  process.on('unhandledRejection', catchLoose);
  const hub = open(dataDir, { ...noSecrets, get: async () => { throw new Error('钥匙串读不了'); } });
  try {
    await expect(hub.toolsReady).resolves.toBeUndefined();
    await hub.ready;
    await sleep(50);
    expect(hub.servers()[0]).toMatchObject({ state: 'failed', tools: [] });
    expect(loose).toEqual([]);
  } finally { process.off('unhandledRejection', catchLoose); await hub.close(); await remote.close(); rmSync(dataDir, { recursive: true, force: true }); }
});
