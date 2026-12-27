import { expect, it } from 'vitest';
import { dueDecision, lateNote, nextAt, parseAt } from '../src/scheduler/timing.ts';

const TZ = 'Asia/Shanghai';
const d = (s: string) => new Date(`${s}+08:00`);
const iso = (x: Date | null | undefined) => x?.toISOString();
const cron = (c: string, next_at: string | null) => ({ kind: 'cron' as const, cron: c, at: null, next_at });

it('cron 下一次按上海时区，跨日跨月', () => {
  const s = { kind: 'cron' as const, cron: '5 8 * * *', at: null };
  expect(iso(nextAt(s, d('2026-11-10T09:00:00'), TZ))).toBe(iso(d('2026-11-11T08:05:00')));
  expect(iso(nextAt(s, d('2026-11-30T09:00:00'), TZ))).toBe(iso(d('2026-12-01T08:05:00')));
});

it('6 段 cron 带秒', () => {
  const s = { kind: 'cron' as const, cron: '*/2 * * * * *', at: null };
  expect(iso(nextAt(s, d('2026-11-10T09:00:01'), TZ))).toBe(iso(d('2026-11-10T09:00:02')));
});

it('一次性：未来返回它，过了返回 null', () => {
  const s = { kind: 'once' as const, cron: null, at: d('2026-11-12T15:00:00').toISOString() };
  expect(iso(nextAt(s, d('2026-11-11T10:00:00'), TZ))).toBe(s.at);
  expect(nextAt(s, d('2026-11-12T16:00:00'), TZ)).toBeNull();
});

it('cron 补跑：5 小时前跑，7 小时前跳过', () => {
  const s = cron('0 8 * * *', d('2026-11-10T08:00:00').toISOString());
  const five = dueDecision(s, d('2026-11-10T13:00:00'), TZ);
  expect(iso(five.run?.dueAt)).toBe(iso(d('2026-11-10T08:00:00')));
  expect(five.run?.lateMs).toBe(5 * 3600_000);
  expect(iso(five.next)).toBe(iso(d('2026-11-11T08:00:00')));
  const seven = dueDecision(s, d('2026-11-10T15:00:00'), TZ);
  expect(seven.run).toBeNull();
  expect(iso(seven.skip)).toBe(iso(d('2026-11-10T08:00:00')));
  expect(iso(seven.next)).toBe(iso(d('2026-11-11T08:00:00')));
});

it('错过三次只认最晚一次', () => {
  const s = cron('0 8 * * *', d('2026-11-07T08:00:00').toISOString());
  const r = dueDecision(s, d('2026-11-10T09:00:00'), TZ);
  expect(iso(r.run?.dueAt)).toBe(iso(d('2026-11-10T08:00:00')));
  expect(r.run?.lateMs).toBe(3600_000);
});

it('没到点什么都不做', () => {
  expect(dueDecision(cron('0 8 * * *', d('2026-11-11T08:00:00').toISOString()), d('2026-11-10T09:00:00'), TZ)).toEqual({ run: null, skip: null, next: null });
});

it('一次性晚 3 天也跑，之后没有下一次', () => {
  const s = { kind: 'once' as const, cron: null, at: null, next_at: d('2026-11-07T15:00:00').toISOString() };
  const r = dueDecision(s, d('2026-11-10T15:00:00'), TZ);
  expect(r.run?.lateMs).toBe(3 * 86400_000);
  expect(r.skip).toBeNull();
  expect(r.next).toBeNull();
});

it('晚到说明四档', () => {
  const due = d('2026-11-10T15:00:00');
  const note = (ms: number, now = new Date(due.getTime() + ms)) => lateNote('交材料', due, now, TZ);
  expect(note(90_000)).toBeNull();
  expect(note(12 * 60_000)).toBe('提醒：交材料。（晚了 12 分钟，原定 15:00）');
  expect(note(130 * 60_000)).toBe('提醒：交材料。（晚了 2 小时 10 分，原定 15:00）');
  expect(note(2 * 3600_000)).toBe('提醒：交材料。（晚了 2 小时，原定 15:00）');
  expect(note(27 * 3600_000)).toBe('提醒：交材料。（晚了 1 天 3 小时，原定 11月10日 15:00）');
});

it('parseAt：本地时间按时区，带时区的 ISO 原样', () => {
  expect(iso(parseAt('2026-11-12 15:00', TZ))).toBe(iso(d('2026-11-12T15:00:00')));
  expect(iso(parseAt('2026-11-12T07:00:00Z', TZ))).toBe(iso(d('2026-11-12T15:00:00')));
  expect(parseAt('明天下午', TZ)).toBeNull();
});
