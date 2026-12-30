import { expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { marked, MessageLine } from '../src/message-search.tsx';

it('命中的词都标出来，大小写不管，原样的字不变', () => {
  expect(marked('Kimi 和 kimi', 'kimi')).toEqual([{ text: 'Kimi', hit: true }, { text: ' 和 ', hit: false }, { text: 'kimi', hit: true }]);
  expect(marked('没有', '别的')).toEqual([{ text: '没有', hit: false }]);
});

it('搜到汇报：露的是气泡里那句；换完搜的词没了就只去掉「1 个任务：」，命中的字仍标得出', () => {
  const line = (snippet: string, q: string, actor: 'yuan' | 'banz' = 'yuan') => renderToStaticMarkup(createElement(MessageLine, {
    hit: { event_id: 'e', conv: 'main', conv_title: '元', actor, at: '2026-12-30T00:00:00Z', snippet }, archived: false, who: '元', q, titles: ['下载页'],
  })).replace(/<\/?mark>/g, '');
  const raw = '1 个任务：下载页 等你处理 push（可以批准或拒绝）。';
  expect(line(raw, '下载')).toContain('元：下载页 待批准推送代码。');
  expect(line(raw, 'push')).toContain('元：下载页 等你处理 push（可以批准或拒绝）。');
  expect(line(raw, 'push')).not.toContain('1 个任务');
  expect(line(raw, '下载', 'banz')).toContain(raw);
});
