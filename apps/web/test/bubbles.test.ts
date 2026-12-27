// 元一条回复里说了几件事，两件事之间单独一行 --- 就是断点。
import { describe, expect, it } from 'vitest';
import { bubbles } from '@yuan/shared/bubbles';

describe('bubbles 分气泡', () => {
  it('没有横线就是一段', () => {
    expect(bubbles('  只有一件事。\n\n换行也还是这一段。 ').map(b => b.text)).toEqual(['只有一件事。\n\n换行也还是这一段。']);
  });

  it('两件事中间一行横线断成两段，at 对得上原文', () => {
    const text = '第一件事的话\n\n---\n\n第二件事的话';
    const out = bubbles(text);
    expect(out.map(b => b.text)).toEqual(['第一件事的话', '第二件事的话']);
    for (const b of out) expect(text.slice(b.at, b.at + b.text.length)).toBe(b.text);
  });

  it('星号和下划线的横线也断', () => {
    expect(bubbles('甲\n***\n乙\n___\n丙').map(b => b.text)).toEqual(['甲', '乙', '丙']);
  });

  it('代码块里的横线不断', () => {
    const text = '先看这个：\n\n```yaml\na: 1\n---\nb: 2\n```\n\n---\n\n再说这个';
    const out = bubbles(text);
    expect(out).toHaveLength(2);
    expect(out[0]?.text).toContain('a: 1\n---\nb: 2');
    expect(out[1]?.text).toBe('再说这个');
  });

  it('开头或结尾的横线不产生空段', () => {
    expect(bubbles('---\n\n只有一件事\n\n---').map(b => b.text)).toEqual(['只有一件事']);
    expect(bubbles('甲\n---\n---\n乙').map(b => b.text)).toEqual(['甲', '乙']);
  });

  it('全空白是空', () => {
    expect(bubbles(' \n\n  ')).toEqual([]);
  });

  it('句子里夹的 --- 不算横线', () => {
    expect(bubbles('a --- b').map(b => b.text)).toEqual(['a --- b']);
  });
});
