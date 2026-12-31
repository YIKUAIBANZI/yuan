import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { request as nodeRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MessagesResponse, StreamEvent } from '@yuan/shared';
import { platform } from '../src/platform/index.ts';
import { Ledger } from '../src/ledger/db.ts';
import { createCore } from '../src/start.ts';
import { StreamHub, isLoopback } from '../src/http/server.ts';
import { startFakeLLM, createGate } from './fakes/fake-llm.ts';
import { boardClient, present, saveConfig, testConfig, waitFor } from './helpers.ts';

let dataDir: string;
let fake: Awaited<ReturnType<typeof startFakeLLM>>;
let core: Awaited<ReturnType<typeof createCore>> | undefined;
let base: string;
let client: Awaited<ReturnType<typeof boardClient>>;
beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'yuan-http-')); fake = await startFakeLLM(); testConfig(dataDir, fake.baseUrl);
});
afterEach(async () => { await core?.close(); core = undefined; await fake.close(); rmSync(dataDir, { recursive: true, force: true }); });
async function start(env: NodeJS.ProcessEnv = { YUAN_TEST_KEY: 'fake-http-key' }) {
  core = await createCore({ dataDir, env, port: 0, retryDelaysMs: [0, 0, 0], output: () => {} });
  base = `http://127.0.0.1:${core.port}`;
  client = await boardClient(dataDir, core.port);
}
async function post(text: string) { return client(`/api/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) }); }
async function hostStatus(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = nodeRequest(`${base}/api/meta`, { headers: { Host: host } }, (res) => { res.resume(); resolve(present(res.statusCode)); });
    req.on('error', reject); req.end();
  });
}
async function history(limit?: number): Promise<MessagesResponse> { return (await client(`/api/messages${limit ? `?limit=${limit}` : ''}`)).json() as Promise<MessagesResponse>; }

it('415、400、413、错误 Host 403；202 前先落盘，meta 只给 key 状态', async () => {
  await start({});
  expect((await client(`/api/messages`, { method: 'POST', body: '{}' })).status).toBe(415);
  for (const body of ['{', '{}', '{"text":"  "}', '{"text":2}', 'null']) {
    expect((await client(`/api/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body })).status).toBe(400);
  }
  expect((await post('字'.repeat(20001))).status).toBe(413);
  expect(await hostStatus('evil.example')).toBe(403);
  for (const host of ['localhost.evil:7788','yuan.localhost.evil:7788','evil.yuan.localhost:7788','foo.localhost:7788']) expect(await hostStatus(host)).toBe(403);
  for (const host of ['yuan.localhost', 'localhost', '127.0.0.1:7788', '127.0.0.2:7788', '[::1]:7788']) {
    expect(await hostStatus(host)).toBe(403);
  }
  expect(await (await client(`/api/meta`)).json()).toEqual({ name: '元', model_configured: true, key_present: false, timezone: 'Asia/Shanghai', machine: platform.info });
  const response = await post('中文已记录'); expect(response.status).toBe(202);
  const recorded = await response.json() as { event_id: string; status: string };
  expect(recorded).toMatchObject({ event_id: 'evt-mac-000001', status: 'recorded' });
  const archive = readdirSync(join(dataDir, 'archive'), { recursive: true, withFileTypes: true }).find((e) => e.isFile());
  expect(readFileSync(join(present(archive).parentPath, present(archive).name), 'utf8')).toContain(recorded.event_id);
  await waitFor(async () => (await history()).status === 'failed');
  expect(await history()).toMatchObject({ pending: [recorded.event_id], failure_text: '模型 key 缺失，消息已记录' });
  expect(fake.requests).toHaveLength(0);
  const root = await client(`/`, { redirect: 'manual' }); expect(root.status).toBe(200); expect(root.headers.get('location')).toBeNull();
  expect((await client(`/api/unknown`)).status).toBe(404);
  expect(root.headers.get('access-control-allow-origin')).toBeNull();
});
it('SSE delta、done 顺序；同 bootId 补发不重复、重启不补旧 bootId', async () => {
  await start();
  const abort = new AbortController();
  const response = await client(`/api/stream`, { signal: abort.signal });
  const reader = present(response.body).getReader(); const decoder = new TextDecoder(); let buffer = '';
  const received: StreamEvent[] = [];
  const read = async () => {
    const chunk = await reader.read(); buffer += decoder.decode(chunk.value, { stream: true });
    let end: number;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
      const id = /^id: (.+)$/m.exec(frame)?.[1];
      const type = /^event: (.+)$/m.exec(frame)?.[1]; const data = /^data: (.+)$/m.exec(frame)?.[1];
      if (id && type && data) received.push({ id, type, data: JSON.parse(data) } as StreamEvent);
    }
  };
  try {
    await post('流式问题');
    while (!received.some((e) => e.type === 'chat.done')) await read();
    expect(received.filter((e) => !e.type.startsWith('agent.') && e.type !== 'conversations.changed' && e.type !== 'activities.changed').at(-1)).toMatchObject({ type: 'chat.done', data: { ok: true, text: '本地回复' } });
    const deltas = received.filter((e) => e.type === 'chat.delta');
    expect(deltas.map((e) => e.data.text).join('')).toBe('本地回复');
    expect(deltas[0]?.data.offset).toBe(0);
    const cursor = present(received[0]).id;
    const replayAbort = new AbortController();
    try {
      const replay = await client(`/api/stream`, { headers: { 'Last-Event-ID': cursor }, signal: replayAbort.signal });
      const replayReader = present(replay.body).getReader(); let raw = '';
      while (!raw.includes('event: chat.done')) raw += decoder.decode((await replayReader.read()).value);
      const ids = [...raw.matchAll(/^id: (.+)$/gm)].map((m) => m[1]);
      expect(ids).toEqual(received.slice(1).map((e) => e.id));
      expect(new Set(ids).size).toBe(ids.length);
    } finally { replayAbort.abort(); }
    abort.abort(); await reader.cancel().catch(() => {});
    await present(core).close(); core = undefined; await start();
    const changed = new AbortController();
    try {
      const restarted = await client(`/api/stream`, { headers: { 'Last-Event-ID': cursor }, signal: changed.signal });
      const raw = decoder.decode((await present(restarted.body).getReader().read()).value);
      expect(raw).toContain(':'); expect(raw).not.toContain('event:');
    } finally { changed.abort(); }
  } finally { abort.abort(); }
});
it('StreamHub 环形缓冲 1000 条、订阅可清理且 bootId 不同不补发', () => {
  const hub = new StreamHub(); const events: StreamEvent[] = [];
  const unsubscribe = hub.subscribe((event) => { events.push(event); });
  const first = hub.publish({ type: 'chat.delta', data: { turn_id: 't', offset: 0, text: '一' } });
  for (let i = 1; i <= 1001; i++) hub.publish({ type: 'chat.delta', data: { turn_id: 't', offset: i, text: '字' } });
  expect(hub.replay(first.id)).toHaveLength(1000);
  expect(hub.replay(present(events.at(-1)).id)).toHaveLength(0);
  expect(hub.replay('different:1')).toEqual([]);
  expect(hub.replay(undefined)).toEqual([]);
  expect(hub.replay(`${first.id.split(':')[0]}:NaN`)).toEqual([]);
  unsubscribe(); hub.publish({ type: 'chat.done', data: { turn_id: 't', event_id: null, text: '失败', ok: false } });
  expect(events).toHaveLength(1002);
});
it('历史最近 N 条按到达顺序，推理期间 pending/running 可见；插话并进同一轮', async () => {
  await start();
  const gate = createGate(); fake.plan.push({ text: '答一', pauseAfterChars: 1, gate }, { text: '答二' });
  await post('用户一'); await waitFor(() => fake.requests.length === 1);
  await post('用户二'); await post('用户三');
  const running = await history(); expect(running.status).toBe('running'); expect(running.pending).toHaveLength(3);
  gate.release(); await waitFor(async () => (await history()).status === 'idle');
  expect((await history(3)).messages.map((e) => e.text)).toEqual(['用户二', '用户三', '答一\n\n答二']);
});
it.each(['0.0.0.0', '192.168.1.1', 'example.com'])('非回环 %s 拒绝启动并释放锁', async (bind) => {
  const config = testConfig(dataDir, fake.baseUrl); config.http.bind = bind; saveConfig(dataDir, config);
  await expect(start()).rejects.toThrow('回环');
});
it('回环校验不把伪造 hostname 或非法 IP 当回环', () => {
  for (const bind of ['127.0.0.2', '127.20.30.40', 'localhost', '::1']) expect(isLoopback(bind)).toBe(true);
  for (const bind of ['127.evil', 'localhost.evil', '127.999.1.1', '::', '0.0.0.0']) expect(isLoopback(bind)).toBe(false);
});

it('inbound 插入失败不能返回 202；流水保留，重启后自动补账回复', async () => {
  await start();
  const insert = vi.spyOn(Ledger.prototype, 'recordUser').mockImplementationOnce(() => { throw new Error('模拟写账失败'); });
  try { expect((await post('先持久化但未入账')).status).toBe(500); } finally { insert.mockRestore(); }
  expect(fake.requests).toHaveLength(0);
  await present(core).close(); core = undefined; await start();
  await waitFor(async () => (await history()).status === 'idle');
  expect(fake.requests).toHaveLength(1); expect((await history()).messages.map((e) => e.text)).toEqual(['先持久化但未入账', '本地回复']);
});
