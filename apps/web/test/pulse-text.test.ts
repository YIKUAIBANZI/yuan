import { expect, it } from 'vitest';
import type { PulseView } from '@yuan/shared';
import { pastText } from '../src/schedule-text.ts';
import { isRoute, rowOf, type Page } from '../src/route.ts';
import { stackTop } from '../src/workspace.tsx';

// 2026-12-05 周六 10:00（东八区）
const now = Date.parse('2026-12-05T10:00:00+08:00');
const at = (s: string) => pastText(`${s}+08:00`, now, 'Asia/Shanghai');

it('pastText：今天、今晚', () => {
  expect(at('2026-12-05T09:05:00')).toBe('今天 9:05');
  expect(at('2026-12-05T10:00:00')).toBe('今天 10:00');
  expect(pastText('2026-12-05T18:30:00+08:00', Date.parse('2026-12-05T23:00:00+08:00'), 'Asia/Shanghai')).toBe('今晚 18:30');
});

it('pastText：昨天、昨晚', () => {
  expect(at('2026-12-04T08:00:00')).toBe('昨天 8:00');
  expect(at('2026-12-04T21:07:00')).toBe('昨晚 21:07');
});

it('pastText：一周内写周几', () => {
  expect(at('2026-12-03T12:00:00')).toBe('周四 12:00');
  expect(at('2026-11-29T12:00:00')).toBe('周日 12:00');
});

it('pastText：同年写月日，跨年写年月日', () => {
  expect(at('2026-11-20T09:00:00')).toBe('11月20日 9:00');
  expect(at('2025-12-31T23:59:00')).toBe('2025年12月31日 23:59');
});

it('pastText：同一时刻，上海是昨晚、纽约是今天', () => {
  const then = '2026-12-04T13:00:00Z';
  expect([pastText(then, now, 'Asia/Shanghai'), pastText(then, now, 'America/New_York')]).toEqual(['昨晚 21:00', '今天 8:00']);
});

it('pastText：纽约夏令时切换前后的「昨晚」', () => {
  const ny = (then: string, at: string) => pastText(then, Date.parse(at), 'America/New_York');
  expect(ny('2026-03-07T21:00:00-05:00', '2026-03-08T08:00:00-04:00')).toBe('昨晚 21:00');
  expect(ny('2026-10-31T21:00:00-04:00', '2026-11-01T08:00:00-05:00')).toBe('昨晚 21:00');
  // 25 小时的那天：隔了整 24 小时还是同一天。
  expect(ny('2026-11-01T00:30:00-04:00', '2026-11-01T23:30:00-05:00')).toBe('今天 0:30');
});

const pulse: PulseView = { enabled: true, today: 0, max: 3, last_at: null, runs: [] };
const lists = (p: PulseView | null) => ({ tasks: [], inbox: [], schedules: [], pulse: p, forgets: [], channels: [], plans: [], panel: 'tasks', bots: [], bot: null }) as unknown as Parameters<typeof stackTop>[1];

it('路由认得 {kind:pulse}，回到的行是 [data-pulse]', () => {
  const route = { panel: 'tasks', tab: 'cron', stack: [{ kind: 'pulse' }] };
  expect(isRoute(route)).toBe(true);
  expect(rowOf({ kind: 'pulse' })).toBe('[data-pulse]');
});

it('stackTop：读到了 pulse 就停在这页，没读到（null）跳过这一层', () => {
  const stack: Page[] = [{ kind: 'pulse' }];
  expect(stackTop(stack, lists(pulse))).toEqual({ depth: 0, detail: { kind: 'pulse' } });
  expect(stackTop(stack, lists(null))).toEqual({ depth: -1, detail: null });
});
