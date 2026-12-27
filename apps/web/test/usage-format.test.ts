import { describe, expect, it } from 'vitest';
import { agoText, bucketText, bucketTick, countText, pctText, tokenText, untilText, usdText } from '../src/settings/usage-format.ts';

describe('tokenText', () => {
  it('一万以下带千分位', () => {
    expect(tokenText(0)).toBe('0');
    expect(tokenText(8200)).toBe('8,200');
  });
  it('万、亿：小于一百留一位小数，去掉多余的 0', () => {
    expect(tokenText(12_345)).toBe('1.2 万');
    expect(tokenText(340_0000)).toBe('340 万');
    expect(tokenText(20_000)).toBe('2 万');
    expect(tokenText(1.2e8)).toBe('1.2 亿');
  });
});

describe('usdText', () => {
  it('没有单价是破折号', () => {
    expect(usdText(null)).toBe('—');
  });
  it('0 就是 $0.00，花了但不到一分写 <$0.01', () => {
    expect(usdText(0)).toBe('$0.00');
    expect(usdText(0.004)).toBe('<$0.01');
    expect(usdText(0.01)).toBe('$0.01');
  });
  it('千分位、两位小数', () => {
    expect(usdText(1234.5)).toBe('$1,234.50');
  });
});

describe('pctText', () => {
  it('四舍五入取整', () => {
    expect(pctText(1, 3)).toBe('33%');
    expect(pctText(1, 1)).toBe('100%');
  });
  it('不到 1% 写 <1%，整体为 0 写 0%', () => {
    expect(pctText(1, 1000)).toBe('<1%');
    expect(pctText(0, 100)).toBe('0%');
    expect(pctText(5, 0)).toBe('0%');
  });
});

describe('countText', () => {
  it('两半都有', () => {
    expect(countText(12, 3)).toBe('12 轮 · 3 个任务');
  });
  it('为 0 的那一半不写', () => {
    expect(countText(12, 0)).toBe('12 轮');
    expect(countText(0, 3)).toBe('3 个任务');
    expect(countText(0, 0)).toBe('');
  });
});

describe('bucketTick / bucketText', () => {
  it('按天：月日，月日不补零', () => {
    expect(bucketTick('2026-12-04')).toBe('12月4日');
    expect(bucketText('2026-01-09')).toBe('1月9日');
  });
  it('按小时：横轴只写钟点，提示里带日期', () => {
    expect(bucketTick('2026-12-04T07')).toBe('7 时');
    expect(bucketText('2026-12-04T07')).toBe('12月4日 7 时');
    expect(bucketText('2026-12-04T00')).toBe('12月4日 0 时');
  });
});

describe('agoText', () => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  const ago = (ms: number) => new Date(now - ms).toISOString();
  it('一分钟内是刚刚', () => {
    expect(agoText(ago(30_000), now)).toBe('刚刚');
  });
  it('分钟、小时、天', () => {
    expect(agoText(ago(5 * 60_000), now)).toBe('5 分钟前');
    expect(agoText(ago(3 * 3600_000 + 10 * 60_000), now)).toBe('3 小时前');
    expect(agoText(ago(2 * 86400_000), now)).toBe('2 天前');
  });
});

describe('untilText', () => {
  const now = Date.parse('2026-12-04T12:00:00Z');
  const after = (min: number) => new Date(now + min * 60_000).toISOString();
  it('一小时内写分钟，已过点也至少 1 分钟', () => {
    expect(untilText(after(32), now)).toBe('32 分钟');
    expect(untilText(after(-5), now)).toBe('1 分钟');
  });
  it('小时带分钟，整点不写分', () => {
    expect(untilText(after(190), now)).toBe('3 小时 10 分');
    expect(untilText(after(120), now)).toBe('2 小时');
  });
  it('天带小时，整天不写小时', () => {
    expect(untilText(after(4 * 1440 + 180), now)).toBe('4 天 3 小时');
    expect(untilText(after(3 * 1440), now)).toBe('3 天');
  });
});
