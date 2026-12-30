import { Cron } from 'croner';
import { expect, test } from 'vitest';
import { startScheduler } from '../../src/scheduler/scheduler.ts';
import { createSchedule } from '../../src/scheduler/store.ts';
import { dueDecision } from '../../src/scheduler/timing.ts';
import { schedFixture } from '../scheduler-helpers.ts';
import { forAll } from './kit.ts';

const ZONES = ['Asia/Shanghai', 'America/New_York', 'Europe/London', 'Australia/Lord_Howe', 'Asia/Kolkata'] as const;
const MINUTE = ['0', '30', '*', '*/15', '5,35'] as const;
const HOUR = ['*', '1', '2', '*/6', '8-23', '0,23'] as const;
const DOM = ['*', '1', '31', '29', '*/5'] as const;
const MONTH = ['*', '2', '3', '10', '11'] as const;
const DOW = ['*', '0', '1-5'] as const;
// 2026 年的换时日前后要多抽。
const EDGES = ['2026-03-08T05:00:00Z', '2026-11-01T04:00:00Z', '2026-03-29T00:00:00Z', '2026-10-25T00:00:00Z', '2026-10-03T14:00:00Z', '2026-12-02T00:00:00Z'].map((s) => Date.parse(s));

test('任意到点的定时：跑和跳恰有其一，跑的那一刻在应到和现在之间，下一次在现在之后', async () => {
  let cron = 0; let skipped = 0;
  await forAll((d) => {
    const next = d.pick(EDGES) + d.int(-3000, 3000) * 60_000 + d.pick([0, 1, 999]);
    return { kind: d.pick(['cron', 'cron', 'once'] as const), expr: `${d.pick(MINUTE)} ${d.pick(HOUR)} ${d.pick(DOM)} ${d.pick(MONTH)} ${d.pick(DOW)}`, tz: d.pick(ZONES), next, late: d.pick([0, 1, 1000, 3_600_000, 6 * 3_600_000, 7 * 3_600_000, 40 * 86_400_000]) };
  }, ({ kind, expr, tz, next, late }) => {
    const now = new Date(next + late);
    const d = dueDecision({ kind, cron: kind === 'cron' ? expr : null, at: kind === 'once' ? new Date(next).toISOString() : null, next_at: new Date(next).toISOString() }, now, tz);
    expect(!!d.run !== !!d.skip).toBe(true);
    const at = (d.run?.dueAt ?? d.skip)?.getTime() as number;
    expect(at).toBeGreaterThanOrEqual(next);
    expect(at).toBeLessThanOrEqual(now.getTime());
    if (d.next) expect(d.next.getTime()).toBeGreaterThan(now.getTime());
    if (kind === 'once') expect(d.next).toBeNull();
    else cron++;
    if (d.skip) skipped++;
  }, { runs: 1500 });
  expect(cron).toBeGreaterThan(700);
  expect(skipped).toBeGreaterThan(50);
});

test('跨换时日按拍推进，同一个到点时刻不跑第二次', () => {
  let ran = 0;
  const exprs = ['30 1 * * *', '30 2 * * *', '0 * * * *', '*/30 1-2 * * *'];
  for (const tz of ZONES) for (const expr of exprs) for (const edge of EDGES.slice(0, 5)) {
    let next: Date | null = new Cron(expr, { timezone: tz }).nextRun(new Date(edge - 86_400_000));
    const seen: number[] = [];
    for (let now = edge - 86_400_000; now <= edge + 86_400_000; now += 15 * 60_000) {
      const d = dueDecision({ kind: 'cron', cron: expr, at: null, next_at: next?.toISOString() ?? null }, new Date(now), tz);
      if (!d.run && !d.skip) continue;
      seen.push((d.run?.dueAt ?? d.skip as Date).getTime());
      next = d.next;
    }
    ran += seen.length;
    expect(seen.every((t, i) => i === 0 || t > (seen[i - 1] as number)), `${tz} ${expr}`).toBe(true);
  }
  expect(ran).toBeGreaterThan(500);
});

test.fails('到点收来话时出错，重启后那次运行不再停在进行中', () => {
  const f = schedFixture();
  const s = createSchedule(f.ledger, { name: '喝水', prompt: '喝水', kind: 'once', cron: null, at: new Date(f.clock.ms + 1000).toISOString(), next_at: new Date(f.clock.ms + 1000).toISOString() }, new Date(f.clock.ms));
  f.scheduler.stop();
  const yuan = { onTurnStart() {}, onTurnEnd() {} };
  const boot = (accept: () => { event_id: string }) => startScheduler({ ledger: f.ledger, config: f.config, hub: { publish() {} }, yuan, accept, now: () => f.clock.ms, tickMs: 1000 });
  f.clock.ms += 2000;
  let tried = 0;
  const error = console.error; console.error = () => {};
  try { boot(() => { tried++; throw new Error('流水写不进去'); }).stop(); }
  finally { console.error = error; }
  expect(tried).toBe(1);
  expect(f.runs(s.id).map((r) => [r.status, r.inbound_id])).toEqual([['running', null]]);
  boot(() => ({ event_id: 'in-again' })).stop();
  expect(f.runs(s.id).map((r) => r.status)).not.toContain('running');
});
