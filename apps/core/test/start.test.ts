import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createCore } from '../src/start.ts';
import { Ledger } from '../src/ledger/db.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { startFakeLLM } from './fakes/fake-llm.ts';
import { boardClient, present, testConfig, waitFor } from './helpers.ts';

let dataDir: string;
let client: Awaited<ReturnType<typeof boardClient>>;
let fake: Awaited<ReturnType<typeof startFakeLLM>>;
let core: Awaited<ReturnType<typeof createCore>> | undefined;
beforeEach(async () => { dataDir = mkdtempSync(join(tmpdir(), 'yuan-start-')); fake = await startFakeLLM(); testConfig(dataDir, fake.baseUrl); });
afterEach(async () => { await core?.close(); core = undefined; await fake.close(); rmSync(dataDir, { recursive: true, force: true }); });
async function start() { core = await createCore({ dataDir, env: { YUAN_TEST_KEY: 'fake-start-key' }, port: 0, output: () => {} }); client = await boardClient(dataDir, core.port); return core; }
async function idle() {
  await waitFor(async () => (await (await client('/api/messages')).json() as { status: string }).status === 'idle');
}
it('活锁阻挡第二个 core；正常 close 可重复并释放锁', async () => {
  await start(); await expect(start()).rejects.toThrow('已有 core');
  await present(core).close(); await present(core).close(); core = undefined;
  expect(existsSync(join(dataDir, 'run/core.lock'))).toBe(false); await start();
});
it('起了 core 以后全局 Response、Request 还是原来那两个', async () => {
  const { Response: response, Request: request } = globalThis;
  await start();
  expect(globalThis.Response).toBe(response);
  expect(globalThis.Request).toBe(request);
});
it('陈旧 pid 锁接管，进程不存在只按 ESRCH 判断', async () => {
  writeFileSync(join(dataDir, 'run/core.lock'), '2147483647\n');
  await start(); expect(present(core).port).toBeGreaterThan(0);
});
it('F1：流水有回复而事务未写，启动只补状态，不调模型；完成后再重启不再回复', async () => {
  const w = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const u = w.user('已回答的问题'); const a = w.assistant('已持久化的回复', `turn-${u.event_id}`, [u.event_id]);
  await start(); await idle(); expect(fake.requests).toHaveLength(0);
  let db = new Ledger(dataDir); expect(db.pending()).toHaveLength(0); expect(db.hasReply(a.turn_id)).toBe(true); db.close();
  await present(core).close(); core = undefined; await start(); await idle(); expect(fake.requests).toHaveLength(0);
  db = new Ledger(dataDir); expect(db.db.prepare('SELECT COUNT(*) AS n FROM replies').get()).toEqual({ n: 1 }); db.close();
});
it('F1：流水有用户而没有 inbound，启动自动补插并回复', async () => {
  new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'UTC' }).user('还没入账');
  await start(); await idle(); expect(fake.requests).toHaveLength(1);
  const db = new Ledger(dataDir); expect(db.pending()).toHaveLength(0); expect(db.db.prepare('SELECT COUNT(*) AS n FROM replies').get()).toEqual({ n: 1 }); db.close();
});

it('监听失败也释放锁，随后仍可启动', async () => {
  const occupied = await createCore({ dataDir, env: {}, port: 0, output: () => {} });
  const secondDir = mkdtempSync(join(tmpdir(), 'yuan-occupied-'));
  testConfig(secondDir, fake.baseUrl);
  try {
    await expect(createCore({ dataDir: secondDir, env: {}, port: occupied.port, output: () => {} })).rejects.toThrow('EADDRINUSE');
    expect(existsSync(join(secondDir, 'run/core.lock'))).toBe(false);
    const retried = await createCore({ dataDir: secondDir, env: {}, port: 0, output: () => {} }); await retried.close();
  } finally { await occupied.close(); rmSync(secondDir, { recursive: true, force: true }); }
});
