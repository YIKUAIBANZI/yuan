import { describe, expect, it } from 'vitest';
import { addMonths, dayPresets, dayShort, dayText, monthGrid, nextHour, shiftWall, timePresets, untilText, wallNow, weekday } from '../src/when.ts';

const labels = (now: string) => timePresets(now).map(p => p.label);

describe('快捷时间', () => {
  it('19:30 以前给「今晚」，到点就不给', () => {
    expect(labels('2026-12-23T19:29')).toContain('今晚 20:00');
    expect(labels('2026-12-23T19:30')).not.toContain('今晚 20:00');
  });

  it('周日的下周一就是明天，不重复给', () => {
    expect(labels('2026-12-27T10:00')).toEqual(['1 小时后', '今晚 20:00', '明天 09:00']);
    expect(dayPresets('2026-12-27').map(p => p.label)).toEqual(['今天', '明天', '一周后']);
  });

  it('周一的下周一是七天后，日子快捷里和「一周后」同一天只给一个', () => {
    expect(timePresets('2026-12-28T10:00').at(-1)).toEqual({ label: '下周一 09:00', at: '2027-01-04T09:00' });
    expect(dayPresets('2026-12-28').map(p => p.label)).toEqual(['今天', '明天', '下周一']);
  });

  it('「1 小时后」向上取到五分钟，跨年也对', () => {
    expect(timePresets('2026-12-31T23:02')[0]).toEqual({ label: '1 小时后', at: '2027-01-01T00:05' });
  });

  it('打开时填好的是至少半小时以后的整点', () => {
    expect(nextHour('2026-12-23T10:30')).toBe('2026-12-23T11:00');
    expect(nextHour('2026-12-31T23:31')).toBe('2027-01-01T01:00');
  });
});

describe('月历', () => {
  it.each([['2026-12', '2026-11-30', '2027-01-03', 35], ['2027-02', '2027-02-01', '2027-02-28', 28], ['2026-11', '2026-10-26', '2026-12-06', 42]])(
    '%s：周一开头、补满整周', (month, first, last, size) => {
      const grid = monthGrid(month);
      expect([grid[0], grid.at(-1), grid.length]).toEqual([first, last, size]);
      expect(weekday(grid[0] as string)).toBe(1);
    });

  it('翻月跨年', () => {
    expect(addMonths('2026-12', 1)).toBe('2027-01');
    expect(addMonths('2027-01', -1)).toBe('2026-12');
  });
});

describe('读法', () => {
  it('近的带昨天今天明天后天，远的只写日期；不是今年的带年份', () => {
    expect(dayText('2026-12-31', '2026-12-31')).toBe('今天，12月31日 周四');
    expect(dayText('2027-01-01', '2026-12-31')).toBe('明天，2027年1月1日 周五');
    expect(dayText('2027-01-02', '2026-12-31')).toBe('后天，2027年1月2日 周六');
    expect(dayText('2026-12-30', '2026-12-31')).toBe('昨天，12月30日 周三');
    expect(dayText('2026-12-20', '2026-12-31')).toBe('12月20日 周日');
    expect(dayShort('2027-01-01', '2026-12-31')).toBe('明天');
  });

  it.each([
    ['2026-12-23T10:00', null], ['2026-12-23T09:00', null], ['2026-12-23T10:45', '45 分钟后'], ['2026-12-23T20:00', '10 小时后'],
    ['2026-12-23T11:30', '1 小时 30 分钟后'], ['2026-12-26T10:00', '3 天后'],
  ])('%s 离现在多久', (at, said) => {
    expect(untilText(at, '2026-12-23T10:00')).toBe(said);
  });

  it.each([
    ['2026-12-23T23:30', 30, '2026-12-24T00:00'], ['2026-12-24T00:00', -30, '2026-12-23T23:30'],
    ['2026-11-30T23:55', 5, '2026-12-01T00:00'], ['2027-03-01T00:00', -30, '2027-02-28T23:30'],
    ['2026-12-31T23:30', 60, '2027-01-01T00:30'], ['2027-01-01T00:00', -5, '2026-12-31T23:55'],
  ])('%s 挪 %i 分钟，日期跟着走', (at, step, to) => {
    expect(shiftWall(at, step)).toBe(to);
  });

  it('现在几点按给的时区算', () => {
    const at = '2026-12-31T16:30:00Z';
    expect(wallNow('Asia/Shanghai', at)).toBe('2027-01-01T00:30');
    expect(wallNow('UTC', at)).toBe('2026-12-31T16:30');
  });
});
