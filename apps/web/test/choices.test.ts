// 元回复里的 [[选项]]：各种写法都画成钮；画不成的也不把 [[ ]] 露给主人。
import { describe, expect, it } from 'vitest';
import { choices, plainReply, streamingChoices } from '@yuan/shared/choices';

describe('choices 摘选项行', () => {
  it('两个选项：摘掉末行，选项另给', () => {
    expect(choices('要查吗？\n[[查]] [[先放着]]')).toEqual({ text: '要查吗？', options: ['查', '先放着'] });
  });

  it('只有一个选项也认', () => {
    expect(choices('导完后回我一句「导好了」，我马上启动运行。\n[[导好了，让 Codex 接着跑]]')).toEqual({ text: '导完后回我一句「导好了」，我马上启动运行。', options: ['导好了，让 Codex 接着跑'] });
  });

  it('句子里夹着的一个 [[词]] 不算', () => {
    expect(choices('看 [[甲]] 那篇')).toEqual({ text: '看 甲 那篇', options: [] });
  });

  it('三个选项、前面有空行、末尾有空白也认', () => {
    expect(choices('要查吗？\n\n\n[[甲]] [[乙]] [[丙]]  \n\n')).toEqual({ text: '要查吗？', options: ['甲', '乙', '丙'] });
  });

  it('选项行后面跟着参考来源：照样出选项，来源留在正文里', () => {
    expect(choices('要不要升到 v2.6.7？\n\n[[直接帮我升到 2.6.7]] [[细看看这次改了什么]] [[先不升]]\n\n参考来源：\nReleases · GitHub\nhttps://github.com/x/releases'))
      .toEqual({ text: '要不要升到 v2.6.7？\n\n参考来源：\nReleases · GitHub\nhttps://github.com/x/releases', options: ['直接帮我升到 2.6.7', '细看看这次改了什么', '先不升'] });
  });

  it('选项之间不留空白也认', () => {
    expect(choices('问？\n[[甲]][[乙]]').options).toEqual(['甲', '乙']);
  });

  it.each([
    ['行内代码里', '写成 `[[甲]] [[乙]]` 就行'],
    ['带方括号的链接', '见 [[1]](https://a.com) 和 [[2]](https://b.com)'],
    ['数组', '结果是 [[1,2],[3,4]]'],
    ['在闭合的代码块里', '例子：\n```\n[[甲]] [[乙]]\n```'],
    ['在没闭合的代码块里', '例子：\n```\n[[甲]] [[乙]]'],
  ])('%s：原样返回、不出选项', (_n, text) => {
    expect(choices(text)).toEqual({ text, options: [] });
  });

  it('长选项照样出钮', () => {
    expect(choices('定一下往哪 deploy：\n[[用 Cloudflare Pages 部署，文案按默认改]] [[等我通了新机器 SSH 再放新机器]] [[先只改文案，暂时不部署]]'))
      .toEqual({ text: '定一下往哪 deploy：', options: ['用 Cloudflare Pages 部署，文案按默认改', '等我通了新机器 SSH 再放新机器', '先只改文案，暂时不部署'] });
  });

  it.each([
    ['四个', '问？\n[[甲]] [[乙]] [[丙]] [[丁]]', ['甲', '乙', '丙', '丁']],
    ['一行一个', '问？\n[[甲]]\n[[乙]]\n\n[[丙]]', ['甲', '乙', '丙']],
    ['列表', '问？\n- [[甲]]\n- [[乙]]', ['甲', '乙']],
    ['编号', '问？\n1. [[甲]]\n2. [[乙]]', ['甲', '乙']],
    ['顿号隔开', '问？\n[[甲]]、[[乙]] 或 [[丙]]', ['甲', '乙', '丙']],
    ['加粗', '问？\n**[[甲]]** **[[乙]]**', ['甲', '乙']],
    ['接在问句后面', '问？[[甲]] [[乙]]', ['甲', '乙']],
    ['混进空的', '问？\n[[甲]] [[ ]]', ['甲']],
    ['选项里有方括号', '问？\n[[改 a[0]]] [[不改]]', ['改 a[0]', '不改']],
  ])('%s：出钮，正文只剩问句', (_n, text, options) => {
    expect(choices(text)).toEqual({ text: '问？', options });
  });

  it.each([
    ['选项后还有别的字', '问？\n[[甲]] [[乙]] 你选', '问？\n甲 乙 你选'],
    ['正文里提到一个', '看 [[甲]]', '看 甲'],
  ])('%s：不出钮，也不露 [[ ]]', (_n, text, shown) => {
    expect(choices(text)).toEqual({ text: shown, options: [] });
  });

  it('问了两回：后一组出钮，前一组只留字', () => {
    expect(choices('一？\n[[甲]] [[乙]]\n二？\n[[丙]] [[丁]]')).toEqual({ text: '一？\n甲 乙\n二？', options: ['丙', '丁'] });
  });

  it('代码块关上之后的选项行照认', () => {
    expect(choices('例子：\n```\nx\n```\n要吗？\n[[甲]] [[乙]]').options).toEqual(['甲', '乙']);
  });
});

describe('streamingChoices 流到一半', () => {
  it('末行是没打完的 [[ 或 [ 就先不画', () => {
    expect(streamingChoices('abc\n[[查')).toBe('abc');
    expect(streamingChoices('abc\n[')).toBe('abc');
  });

  it('选项打完了、后面还在出来源：选项行不露出来', () => {
    expect(streamingChoices('问？\n[[甲]] [[乙]]\n参考')).toBe('问？\n\n参考');
  });

  it('一个字一个字地出，哪一刻都不露 [[', () => {
    for (const full of ['问？\n[[甲乙]] [[丙丁]]', '问？\n- [[甲乙]]\n- [[丙丁]]', '问？[[甲乙]] [[丙丁]]']) {
      for (let n = 1; n <= full.length; n++) expect(streamingChoices(full.slice(0, n))).not.toMatch(/\[|\]/);
      expect(streamingChoices(full)).toBe('问？');
    }
  });

  it('普通的链接开头不动', () => {
    expect(streamingChoices('abc\n[link](x)')).toBe('abc\n[link](x)');
  });
});

it('压成一行的摘要：不露分气泡的 --- 和 [[ ]]；代码里的 --- 不动', () => {
  expect(plainReply('两件都派了。\n\n---\n\n甲：写脚本。\n\n---\n\n要停吗？\n[[停]] [[不停]]')).toBe('两件都派了。\n甲：写脚本。\n要停吗？');
  expect(plainReply('```\n---\n```')).toBe('```\n---\n```');
});
