import { describe, expect, it } from 'vitest';
import { shortTime } from '../src/side-rows.tsx';

// 按本地时间造，哪个时区跑都是同一个日历天。
const at = (y: number, m: number, d: number, h = 12, min = 0) => new Date(y, m - 1, d, h, min);
/** 「现在」是 2026-12-31 周四中午。 */
const shown = (then: Date, now = at(2026, 12, 31)) => shortTime(then.toISOString(), now.getTime());

describe('左栏行尾的时间', () => {
  it('今天写时分', () => {
    expect(shown(at(2026, 12, 31, 9, 5))).toBe('09:05');
    expect(shown(at(2026, 12, 31, 0, 0))).toBe('00:00');
  });

  it('按日历天算昨天，不按 24 小时', () => {
    expect(shown(at(2026, 12, 30, 23, 59), at(2026, 12, 31, 0, 1))).toBe('昨天');
    expect(shown(at(2026, 12, 30, 0, 1), at(2026, 12, 31, 23, 59))).toBe('昨天');
  });

  it('2 到 6 天前写周几，满 7 天写月/日', () => {
    expect(shown(at(2026, 12, 29))).toBe('周二');
    expect(shown(at(2026, 12, 25))).toBe('周五');
    expect(shown(at(2026, 12, 24, 23, 59))).toBe('12/24');
  });

  it('往年的带年份；跨年一周内仍写昨天和周几', () => {
    expect(shown(at(2025, 12, 24))).toBe('2025/12/24');
    expect(shown(at(2026, 12, 31, 23, 0), at(2027, 1, 1, 1))).toBe('昨天');
    expect(shown(at(2026, 12, 30), at(2027, 1, 2))).toBe('周三');
  });
});
