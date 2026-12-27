import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { readArchive, zonedTimestamp } from '../src/memory/archive.ts';
import { MemoryWriter } from '../src/memory/writer.ts';

let dataDir: string;
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'yuan-archive-')); });
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });
it('崩溃半行保留、读取跳过、再写前补换行，跨天跨月恢复序号', () => {
  let now = new Date('2026-01-31T15:59:59Z');
  let writer = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'Asia/Shanghai', now: () => now });
  const first = writer.user('中文原文');
  const path = join(dataDir, 'archive/2026/01/2026-01-31.mac.jsonl');
  expect(first).toMatchObject({ event_id: 'evt-mac-000001', device_seq: 1, thread_id: 'thr-main', actor: 'banz', parent_event_id: null, recorded_at: '2026-01-31T23:59:59+08:00' });
  appendFileSync(path, '{"device_seq":999');
  writer = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'Asia/Shanghai', now: () => now });
  const second = writer.user('第二条');
  expect(second.device_seq).toBe(2);
  expect(second.parent_event_id).toBe(first.event_id);
  const raw = readFileSync(path, 'utf8');
  expect(raw).toContain('{"device_seq":999\n{');
  expect(raw).toContain('中文原文');
  expect(raw).not.toMatch(/\\u[0-9a-f]{4}/i);
  now = new Date('2026-01-31T16:00:01Z');
  writer.user('跨月');
  const next = join(dataDir, 'archive/2026/02/2026-02-01.mac.jsonl');
  appendFileSync(next, '{bad');
  writer = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'Asia/Shanghai', now: () => now });
  expect(writer.user('重启').device_seq).toBe(4);
  expect(readArchive(dataDir, 'mac')).toHaveLength(4);
});
it('最新文件只有坏行时回看旧文件，别的设备不影响恢复', () => {
  new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'UTC', now: () => new Date('2026-01-01Z') }).user('一');
  const other = new MemoryWriter({ dataDir, deviceId: 'other', timezone: 'UTC' });
  other.user('别的设备');
  const writer = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'UTC', now: () => new Date('2026-01-02Z') });
  const event = writer.user('二');
  const path = join(dataDir, 'archive/2026/01/2026-01-02.mac.jsonl');
  // 模拟只留下不合法的事件行。
  appendFileSync(path, '\n{"device_seq":9000}\n');
  expect(new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'UTC' }).user('三').device_seq).toBe(event.device_seq + 1);
});
it('回复的 parent_event_id 指向它答的最后一条', () => {
  const w = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'UTC' });
  const u1 = w.user('用户一');
  const u2 = w.user('用户二');
  const u3 = w.user('用户三');
  const a1 = w.assistant('回复一', 'turn-1', [u1.event_id]);
  expect(a1.parent_event_id).toBe(u1.event_id);
  const a2 = w.assistant('回复二', 'turn-2', [u2.event_id, u3.event_id]);
  expect(a2.parent_event_id).toBe(u3.event_id);
});
it('时区偏移随夏令时变化', () => {
  expect(zonedTimestamp(new Date('2026-07-01T00:00:00Z'), 'America/New_York')).toBe('2026-06-30T20:00:00-04:00');
  expect(zonedTimestamp(new Date('2026-01-01T00:00:00Z'), 'America/New_York')).toBe('2025-12-31T19:00:00-05:00');
});

it('最新一天只有坏行时仍从更早的合法文件恢复序号', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const writer = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'UTC', now: () => new Date('2026-01-31T12:00:00Z') });
  writer.user('最后合法消息');
  mkdirSync(join(dataDir, 'archive/2026/02'), { recursive: true });
  const file = join(dataDir, 'archive/2026/02/2026-02-01.mac.jsonl');
  writeFileSync(file, '{"device_seq":99999}\n{bad');
  const resumed = new MemoryWriter({ dataDir, deviceId: 'mac', timezone: 'UTC', now: () => new Date('2026-02-01T12:00:00Z') });
  expect(resumed.user('恢复').device_seq).toBe(2);
  expect(readFileSync(file, 'utf8')).toContain('{bad\n{');
});
