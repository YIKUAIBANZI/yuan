import { describe, expect, it } from 'vitest';
import { dayGroups, dotWindow, keyTarget, loadStart, timeRatio } from '../src/prototypes/navigation-model.ts';
import { segments } from '../src/prototypes/navigation-fixture.ts';

describe('对话导航原型的可见行为', () => {
  it('一个点代表连续段，同话题跨段不合并', () => {
    expect(segments).toHaveLength(42);
    expect(new Set(segments.map(s => s.id)).size).toBe(42);
    expect(segments.filter(s => s.topic === '浏览器登录').length).toBeGreaterThan(1);
    expect(segments[0]?.topic).toBe(segments[1]?.topic);
  });

  it.each([5, 7, 9])('%i 点翻页保持页边界，末页不重复前页', size => {
    expect(dotWindow('paged', 13, size, 42)).toEqual({ start: Math.floor(13 / size) * size, end: Math.min(42, (Math.floor(13 / size) + 1) * size) });
    const last = dotWindow('paged', 41, size, 42);
    expect(last.end).toBe(42);
    expect(last.start % size).toBe(0);
  });

  it.each([5, 7, 9])('%i 点窗把当前段居中，两端夹紧不丢段', size => {
    expect(dotWindow('centered', 20, size, 42)).toEqual({ start: 20 - Math.floor(size / 2), end: 21 + Math.floor(size / 2) });
    expect(dotWindow('centered', 0, size, 42)).toEqual({ start: 0, end: size });
    expect(dotWindow('centered', 41, size, 42)).toEqual({ start: 42 - size, end: 42 });
    expect(dotWindow('centered', 1, size, 3)).toEqual({ start: 0, end: 3 });
  });

  it('刻度按经过时间分配，空白日期占真实距离', () => {
    expect(timeRatio(10, 10, 110)).toBe(0);
    expect(timeRatio(35, 10, 110)).toBe(.25);
    expect(timeRatio(110, 10, 110)).toBe(1);
    expect(timeRatio(10, 10, 10)).toBe(0);
    const days = dayGroups(segments);
    expect(days.flatMap(d => d.segments)).toEqual(segments);
    expect(days.some(d => d.day === '2026-11-26')).toBe(false);
  });

  it('键盘前后逐段、Home 到最早、End 回最新且边界夹紧', () => {
    expect(keyTarget('ArrowUp', 0, 42)).toBe(0);
    expect(keyTarget('ArrowLeft', 20, 42)).toBe(19);
    expect(keyTarget('ArrowRight', 20, 42)).toBe(21);
    expect(keyTarget('ArrowDown', 41, 42)).toBe(41);
    expect(keyTarget('Home', 20, 42)).toBe(0);
    expect(keyTarget('End', 20, 42)).toBe(41);
    expect(keyTarget('Tab', 20, 42)).toBeNull();
  });

  it('只在目标超出已载正文时按批补载，已载段不重复取', () => {
    expect(loadStart(35, 20, 7)).toBe(14);
    expect(loadStart(35, 0, 7)).toBe(0);
    expect(loadStart(14, 20, 7)).toBe(14);
  });
});
