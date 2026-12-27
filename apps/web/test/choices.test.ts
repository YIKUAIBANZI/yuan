// 元回复里单独一行的 [[选项]]：只认干净的 1–3 个，别的样子一概当正文。
import { describe, expect, it } from 'vitest';
import { choices, streamingChoices } from '@yuan/shared/choices';

describe('choices 摘选项行', () => {
  it('两个选项：摘掉末行，选项另给', () => {
    expect(choices('要查吗？\n[[查]] [[先放着]]')).toEqual({ text: '要查吗？', options: ['查', '先放着'] });
  });

  it('只有一个选项也认', () => {
    expect(choices('导完后回我一句「导好了」，我马上启动运行。\n[[导好了，让 Codex 接着跑]]')).toEqual({ text: '导完后回我一句「导好了」，我马上启动运行。', options: ['导好了，让 Codex 接着跑'] });
  });

  it('句子里夹着的一个 [[词]] 不算', () => {
    expect(choices('看 [[甲]] 那篇').options).toEqual([]);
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
    ['四个选项', '问？\n[[甲]] [[乙]] [[丙]] [[丁]]'],
    ['选项后还有别的字', '问？\n[[甲]] [[乙]] 你选'],
    ['空选项', '问？\n[[甲]] [[ ]]'],
    ['选项超过 24 字', `问？\n[[甲]] [[${'长'.repeat(25)}]]`],
    ['在闭合的代码块里', '例子：\n```\n[[甲]] [[乙]]\n```'],
    ['在没闭合的代码块里', '例子：\n```\n[[甲]] [[乙]]'],
  ])('%s：原样返回、不出选项', (_n, text) => {
    expect(choices(text)).toEqual({ text, options: [] });
  });

  it('刚好 24 字的选项认', () => {
    expect(choices(`问？\n[[甲]] [[${'长'.repeat(24)}]]`).options).toHaveLength(2);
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

  it('普通的链接开头不动', () => {
    expect(streamingChoices('abc\n[link](x)')).toBe('abc\n[link](x)');
  });
});
