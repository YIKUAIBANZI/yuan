import { describe, expect, it } from 'vitest';
import { joinLines, pageAt, readingLine } from '../src/pdf-place.ts';

describe('pageAt', () => {
  // 三张纸，上沿在 0、500、1000。
  const at = (y: number) => pageAt(3, i => i * 500, y);
  it('按上沿找第几张，缝里的算上一张', () => {
    expect(at(499)).toBe(0);
    expect(at(500)).toBe(1);
    expect(at(999)).toBe(1);
  });
  it('第一页以上还是第一页，过了最后一页的上沿就是最后一页', () => {
    expect(at(-30)).toBe(0);
    expect(at(1000)).toBe(2);
    expect(at(99_999)).toBe(2);
    expect(pageAt(1, () => 0, 700)).toBe(0);
  });
});

describe('readingLine', () => {
  // 一屏 600，能滚 3000。
  it('中间看屏幕正中', () => {
    expect(readingLine(1500, 600, 3000)).toBe(1800);
  });
  it('停在最上面看顶，滚到底看底', () => {
    expect(readingLine(0, 600, 3000)).toBe(0);
    expect(readingLine(3000, 600, 3000)).toBe(3600);
  });
  it('靠近头尾时越往下滚线越往下，不往回跳', () => {
    let last = -1;
    for (let top = 0; top <= 3000; top += 10) {
      const line = readingLine(top, 600, 3000);
      expect(line).toBeGreaterThan(last);
      last = line;
    }
  });
  it('整份一屏放得下是第一页；只能滚一点点时两头仍是第一页和最后一页', () => {
    expect(readingLine(0, 600, 0)).toBe(0);
    expect(readingLine(0, 600, 100)).toBe(0);
    expect(readingLine(100, 600, 100)).toBe(700);
  });
});

describe('joinLines', () => {
  it('中文、日文、全角标点处的换行接起来，不留空格', () => {
    expect(joinLines('预览要能连续往下\n滚，\n页宽贴着右栏。 \n 下一句')).toBe('预览要能连续往下滚，页宽贴着右栏。下一句');
    expect(joinLines('ひら\nカナ')).toBe('ひらカナ');
  });
  it('英文、数字、中英交界处的换行原样留着', () => {
    expect(joinLines('page width\nfollows the panel')).toBe('page width\nfollows the panel');
    expect(joinLines('共 12\n页')).toBe('共 12\n页');
    expect(joinLines('打开\nPDF')).toBe('打开\nPDF');
  });
  it('没有换行的空格不动', () => {
    expect(joinLines('中 文')).toBe('中 文');
  });
});
