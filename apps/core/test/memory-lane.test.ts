import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi, afterEach } from 'vitest';
import { retryAt } from '../src/dream/runs.ts';
import { shouldConsolidate, startLane } from '../src/memory/lane.ts';
import { memoryFixture } from './memory-fixture.ts';
import { createGate } from './fakes/fake-llm.ts';
import { waitFor } from './helpers.ts';
import { readArchiveLines } from '../src/memory/archive.ts';
import { parseMemory } from '../src/memory/format.ts';

const now = new Date('2026-11-07T16:01:00Z');
const ready = { now, lastEventAt: new Date('2026-11-07T15:00:00Z'), todayRunsOk: 0, hasNew: true, online: true, idleMin: 30, dailyMax: 1 };
afterEach(() => vi.useRealTimers());
it.each([
  [{ todayRunsOk: 1 }, false], [{ lastEventAt: now }, false], [{ hasNew: false }, false],
  [{ online: false }, false], [{ dailyMax: 0 }, false], [{}, true],
])('D64 真值表 %j', (overrides, run) => expect(shouldConsolidate({ ...ready, ...overrides }).run).toBe(run));
it('lane 假时钟三个 tick 只整理一次；按配置时区取当天成功数；stop 不再触发', async () => {
  vi.useFakeTimers(); vi.setSystemTime(ready.lastEventAt); const f = memoryFixture(); f.writer.user('默认中文'); vi.setSystemTime(now);
  f.fake.plan.push({ text: JSON.stringify({ actions: [] }) });
  const lane = startLane({ ...f, env: { YUAN_TEST_KEY: 'fake' }, online: async () => true });
  await vi.advanceTimersByTimeAsync(3 * 60_000); await lane.stop();
  expect(f.fake.requests).toHaveLength(1);
  expect(f.ledger.db.prepare('SELECT day,status FROM consolidation_runs').all()).toEqual([{ day: '2026-11-08', status: 'ok' }]);
  await vi.advanceTimersByTimeAsync(60_000); expect(f.fake.requests).toHaveLength(1);
});
it('tick 未完成时后续 tick 共用一次工作；stop 等待退出，不让 SQLite 提前关闭', async () => {
  vi.useFakeTimers(); vi.setSystemTime(ready.lastEventAt); const f = memoryFixture(); f.writer.user('中文'); vi.setSystemTime(now);
  let release: (ready: boolean) => void = () => {}; const probe = new Promise<boolean>(resolve => { release = resolve; }); const online = vi.fn(() => probe);
  f.fake.plan.push({ text: '{"actions":[]}' }); const lane = startLane({ ...f, env: { YUAN_TEST_KEY: 'fake' }, online });
  const first = lane.tick(); const next = lane.tick(); expect(first).toBe(next); expect(online).toHaveBeenCalledTimes(1);
  const stopped = lane.stop(); release(true); await stopped; await first;
  expect(f.fake.requests).toHaveLength(0);
});
it('离线无模型请求；整理达上限后闲置再久也不写线索卡', async () => {
  const f = memoryFixture(); f.writer.user('中文'); f.config.memory.consolidate_daily_max = 0;
  const time = () => new Date(Date.now() + 11 * 60_000); let isOnline = false;
  const lane = startLane({ ...f, env: { YUAN_TEST_KEY: 'fake' }, now: time, online: async () => isOnline });
  await lane.tick(); expect(f.fake.requests).toHaveLength(0); isOnline = true;
  await lane.tick(); await lane.stop(); expect(f.fake.requests).toHaveLength(0);
  expect(existsSync(join(f.dataDir, 'memory/threads'))).toBe(false);
  expect(f.ledger.db.prepare('SELECT card_path FROM threads WHERE card_path IS NOT NULL').all()).toEqual([]);
  expect(f.ledger.db.prepare("SELECT COUNT(*) AS n FROM model_calls WHERE role='note'").get()).toEqual({ n: 0 });
  expect(f.ledger.db.prepare('SELECT * FROM consolidation_runs').all()).toEqual([]);
});
it('失败不占当天名额：不每拍重来，隔五分钟再试就成', async () => {
  vi.useFakeTimers(); vi.setSystemTime(ready.lastEventAt); const f = memoryFixture(); f.writer.user('中文'); vi.setSystemTime(now);
  f.fake.plan.push({ status: 500 }, { text: '{"actions":[]}' });
  const lane = startLane({ ...f, env: { YUAN_TEST_KEY: 'fake' }, online: async () => true });
  await vi.advanceTimersByTimeAsync(4 * 60_000); expect(f.fake.requests).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(3 * 60_000); await lane.stop();
  expect(f.fake.requests).toHaveLength(2); expect(f.ledger.db.prepare('SELECT status,COUNT(*) AS n FROM consolidation_runs GROUP BY status ORDER BY status').all()).toEqual([{ status: 'failed', n: 1 }, { status: 'ok', n: 1 }]);
});
it('172 手动触发只跳过 active，立即返回并复用 writer；完成仍写 memory_change 和 runs', async () => {
  const f = memoryFixture(); const u = f.writer.user('默认中文'); const gate = createGate();
  const lane = startLane({ ...f, env: { YUAN_TEST_KEY: 'fake' }, online: async () => true });
  f.fake.plan.push({ gate, text: JSON.stringify({ actions: [{ op: 'add', kind: 'preference', file: 'preferences.md', section: '偏好', status: 'stated', text: '默认中文', condition: null, src: [u.event_id] }] }) });
  try {
    expect(await lane.consolidateNow()).toMatchObject({ status: 'started', reason: 'ready' });
    await waitFor(() => f.fake.requests.length === 1);
    expect(await lane.consolidateNow()).toMatchObject({ status: 'running', reason: 'running' });
    const tick = lane.tick(); expect(f.fake.requests).toHaveLength(1);
    gate.release(); await tick;
    expect(parseMemory(f.writer.readMemory('preferences.md').text).items[0]?.src).toEqual([u.event_id]);
    expect(readArchiveLines(f.dataDir).some(e => e.type === 'memory_change')).toBe(true);
    expect(f.ledger.db.prepare('SELECT status FROM consolidation_runs').all()).toEqual([{ status: 'ok' }]);
  } finally { gate.release(); await lane.stop(); }
});
it.each(['daily_limit', 'no_new', 'offline'] as const)('172 手动触发仍遵守 %s，且不调用整理模型', async reason => {
  const f = memoryFixture(); if (reason !== 'no_new') f.writer.user('中文');
  if (reason === 'daily_limit') f.config.memory.consolidate_daily_max = 0;
  const lane = startLane({ ...f, env: { YUAN_TEST_KEY: 'fake' }, online: async () => reason !== 'offline' });
  try {
    expect(await lane.consolidateNow()).toMatchObject({ status: 'blocked', reason });
    await lane.tick(); expect(f.fake.requests).toHaveLength(0);
  } finally { await lane.stop(); }
});
it('172 自动 tick 正在探测时手动请求不重复启动，stop 后不能启动', async () => {
  const f = memoryFixture(); f.writer.user('中文'); let release: (online: boolean) => void = () => {};
  const online = vi.fn(() => new Promise<boolean>(resolve => { release = resolve; }));
  const lane = startLane({ ...f, env: { YUAN_TEST_KEY: 'fake' }, online });
  const tick = lane.tick();
  try {
    expect(await lane.consolidateNow()).toMatchObject({ status: 'running', reason: 'running' });
    expect(online).toHaveBeenCalledTimes(1);
  } finally { release(false); await tick; await lane.stop(); }
  expect(await lane.consolidateNow()).toMatchObject({ status: 'blocked', reason: 'stopped' });
});
it('172 手动成功计入当天限额；调高限额后仍不能重复整理已消费流水', async () => {
  const f = memoryFixture(); f.writer.user('中文'); f.config.memory.consolidate_daily_max = 1;
  const lane = startLane({ ...f, env: { YUAN_TEST_KEY: 'fake' }, online: async () => true });
  f.fake.plan.push({ text: '{"actions":[]}' });
  try {
    expect(await lane.consolidateNow()).toMatchObject({ status: 'started' }); await lane.tick();
    expect(await lane.consolidateNow()).toMatchObject({ status: 'blocked', reason: 'daily_limit' }); await lane.tick();
    f.config.memory.consolidate_daily_max = 2;
    expect(await lane.consolidateNow()).toMatchObject({ status: 'blocked', reason: 'no_new' });
    expect(f.fake.requests).toHaveLength(1);
  } finally { await lane.stop(); }
});
it('连着失败就越隔越久，上一次成了就不等；手动整理不受限', async () => {
  const f = memoryFixture(); f.writer.user('中文');
  const run = (i: number, status: string) => f.ledger.db.prepare("INSERT INTO consolidation_runs(id,device_id,day,variant,model,status,from_seq,to_seq,event_ids,started_at,finished_at) VALUES(?,'mac','2026-11-08','purpose','router',?,0,0,'[]',?,?)")
    .run(`r${i}`, status, new Date(now.getTime() + i * 1000).toISOString(), now.toISOString());
  const wait = (i: number) => ((retryAt(f.ledger, 'consolidate') as number) - now.getTime() - i * 1000) / 60_000;
  expect(retryAt(f.ledger, 'consolidate')).toBeNull();
  const waits = [1, 2, 3, 4, 5].map((i) => { run(i, 'failed'); return wait(i); });
  expect(waits).toEqual([5, 15, 30, 60, 60]);
  const lane = startLane({ ...f, env: { YUAN_TEST_KEY: 'fake' }, now: () => new Date(now.getTime() + 6000), online: async () => true });
  f.fake.plan.push({ text: '{"actions":[]}' });
  await lane.tick(); expect(f.fake.requests).toHaveLength(0);
  expect(await lane.consolidateNow()).toMatchObject({ status: 'started' });
  await waitFor(() => f.fake.requests.length === 1); await lane.stop();
  expect(retryAt(f.ledger, 'consolidate')).toBeNull();
});
