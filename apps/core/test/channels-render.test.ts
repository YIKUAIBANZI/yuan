import { describe, expect, it } from 'vitest';
import { renderParts } from '../src/channels/render.ts';

const md = [
  '# 标题',
  '',
  '这是 **粗体**、*斜体* 和 `a<b` 以及 [链接](https://x.cn/?a=1&b=2)。',
  '',
  '- 第一项',
  '* 第二项 **重点**',
  '',
  '```ts',
  'const a = 1 < 2;',
  '  return a;',
  '```',
].join('\n');

describe('renderParts 格式', () => {
  it('html：Telegram 子集，转义 < > &', () => {
    const [out] = renderParts(md, 'html', Infinity);
    expect(out).toContain('<b>标题</b>');
    expect(out).toContain('<b>粗体</b>');
    expect(out).toContain('<i>斜体</i>');
    expect(out).toContain('<code>a&lt;b</code>');
    expect(out).toContain('<a href="https://x.cn/?a=1&amp;b=2">链接</a>');
    expect(out).toContain('- 第一项\n- 第二项 <b>重点</b>');
    expect(out).toContain('<pre><code class="language-ts">const a = 1 &lt; 2;\n  return a;</code></pre>');
  });

  it('whatsapp：星号、下划线、链接带括号', () => {
    const [out] = renderParts(md, 'whatsapp', Infinity);
    expect(out).toContain('*标题*');
    expect(out).toContain('*粗体*、_斜体_');
    expect(out).toContain('链接 (https://x.cn/?a=1&b=2)');
    expect(out).toContain('```\nconst a = 1 < 2;\n  return a;\n```');
  });

  it('plain：没有格式符号，代码保留缩进', () => {
    const [out] = renderParts(md, 'plain', Infinity);
    expect(out).toBe([
      '标题',
      '',
      '这是 粗体、斜体 和 a<b 以及 链接 https://x.cn/?a=1&b=2。',
      '',
      '- 第一项',
      '- 第二项 重点',
      '',
      'const a = 1 < 2;',
      '  return a;',
    ].join('\n'));
  });

  it('markdown：原样', () => {
    expect(renderParts(md, 'markdown', Infinity)).toEqual([md]);
  });

  it('snake_case 和单个星号不当斜体', () => {
    expect(renderParts('call my_func_name 2*3*4', 'html', Infinity)).toEqual(['call my_func_name 2*3*4']);
  });
});

describe('renderParts 切段', () => {
  it('先在段落之间切，不加续标记', () => {
    const parts = renderParts('第一段内容。\n\n第二段内容。\n\n第三段内容。', 'plain', 12);
    expect(parts).toEqual(['第一段内容。', '第二段内容。', '第三段内容。']);
  });

  it('段内在句末切，再不行才硬切', () => {
    expect(renderParts('一二三。四五六。七八九。', 'plain', 8)).toEqual(['一二三。四五六。', '七八九。']);
    expect(renderParts('abcdefghij', 'plain', 4)).toEqual(['abcd', 'efgh', 'ij']);
    expect(renderParts('line one\nline two', 'plain', 10)).toEqual(['line one', 'line two']);
  });

  it('不切进代码块；超长代码块硬切并补围栏', () => {
    const fence = '```\nl1\nl2\nl3\nl4\n```';
    expect(renderParts(`前言。\n\n${fence}`, 'whatsapp', 20)).toEqual(['前言。', fence]);
    const parts = renderParts(fence, 'whatsapp', 14);
    expect(parts).toEqual(['```\nl1\nl2\n```', '```\nl3\nl4\n```']);
  });

  it('html 按渲染后长度算，且每段标签完整', () => {
    const text = '**甲乙丙丁。**&&&&。**戊己庚辛。**';
    const parts = renderParts(text, 'html', 30);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(30);
      expect((p.match(/<b>/g) ?? []).length).toBe((p.match(/<\/b>/g) ?? []).length);
    }
    expect(parts.join('')).toContain('&amp;&amp;&amp;&amp;');
  });

  it('Infinity 不切', () => {
    const long = '字'.repeat(10000);
    expect(renderParts(long, 'plain', Infinity)).toEqual([long]);
  });

  it('中文长文按 2000 字切，每段不超长且不丢字', () => {
    const sentence = '这是一句用来凑长度的中文话，没有任何特别含义。';
    const text = Array.from({ length: 6 }, () => sentence.repeat(30)).join('\n\n');
    const parts = renderParts(text, 'plain', 2000);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(2000);
    expect(parts.join('').replace(/\s/g, '')).toBe(text.replace(/\s/g, ''));
    // 句末切：每段都以句号结尾，不会切在句子中间
    for (const p of parts) expect(p.endsWith('。')).toBe(true);
  });

  it('横线把一条回复分成几条消息，每条里没有横线', () => {
    const text = '第一件事的话。\n\n---\n\n第二件事的话。';
    for (const format of ['html', 'markdown'] as const) {
      const parts = renderParts(text, format, 4000);
      expect(parts).toEqual(['第一件事的话。', '第二件事的话。']);
      for (const p of parts) expect(p).not.toContain('---');
    }
  });

  it('没有横线的短文本还是一条', () => {
    expect(renderParts('第一件事的话。\n\n第二件事的话。', 'html', 4000)).toHaveLength(1);
  });

  it('空文本没有段', () => {
    expect(renderParts('  \n ', 'plain', 100)).toEqual([]);
  });
});

it('粗体和链接文字里的 & 和 < 只转义一次', () => {
  expect(renderParts('**a & b** [c<d](http://x.io/?a=1&b=2)', 'html', 4096)).toEqual(['<b>a &amp; b</b> <a href="http://x.io/?a=1&amp;b=2">c&lt;d</a>']);
});
