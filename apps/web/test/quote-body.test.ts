import { describe, expect, it } from 'vitest';
import { QUOTE_MAX, quoteBody } from '../src/quote-body.ts';

describe('quoteBody', () => {
  it('没有引用就是 say 本身', () => {
    expect(quoteBody([], '整体再短一点')).toBe('整体再短一点');
    expect(quoteBody([], '')).toBe('');
  });

  it('带评论：换行开头，引用一行、评论一行，条间空一行，最后接 say', () => {
    const body = quoteBody([{ text: '入选标准', note: '太严了' }, { text: '来源分层', note: '加例子' }], '整体再短一点');
    expect(body).toBe('\n> 入选标准\n太严了\n\n> 来源分层\n加例子\n\n整体再短一点');
  });

  it('评论为空没有评论行；say 为空没有尾句', () => {
    expect(quoteBody([{ text: '一段', note: '' }], '')).toBe('\n> 一段');
    expect(quoteBody([{ text: '一段', note: '  ' }, { text: '二段', note: '好' }], '')).toBe('\n> 一段\n\n> 二段\n好');
  });

  it('空白压成一个空格', () => {
    expect(quoteBody([{ text: '  第一行\n\n  第二行\t\t第三  段 ', note: '' }], '')).toBe('\n> 第一行 第二行 第三 段');
  });

  it('超过 QUOTE_MAX 字截断加省略号，正好不截', () => {
    const exact = '字'.repeat(QUOTE_MAX);
    expect(quoteBody([{ text: exact, note: '' }], '')).toBe(`\n> ${exact}`);
    expect(quoteBody([{ text: `${exact}多`, note: '' }], '')).toBe(`\n> ${exact}…`);
  });
});
