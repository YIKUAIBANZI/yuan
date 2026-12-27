import { createElement } from 'react';
import { expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { StreamText } from '../src/chat-parts.tsx';
import type { Stream } from '../src/chat-state.ts';
import { Segmented } from '../src/segmented.tsx';

const options = [['a', '甲'], ['b', '乙'], ['c', '丙']] as const;
const tabIndexes = (html: string) => [...html.matchAll(/data-key="(\w)"[^>]*?tabindex="(-?\d)"/gi)].map(m => [m[1], m[2]]);
const render = (value: string) => tabIndexes(renderToStaticMarkup(createElement(Segmented<'a' | 'b' | 'c'>, { options, value: value as 'a', onChange: () => {}, label: '分段' })));

it('分段：值不在选项里时第一格接 Tab', () => {
  expect(render('')).toEqual([['a', '0'], ['b', '-1'], ['c', '-1']]);
});

it('分段：值对得上时只有选中那格接 Tab', () => {
  expect(render('b')).toEqual([['a', '-1'], ['b', '0'], ['c', '-1']]);
});

// 同一条流切成几段，每段显示的字必须是整条流按 from..to 截下来的那一截。
it('流式回复：每段显示的字和整条流拼起来再截的一样', () => {
  const chunks = ['你好，', '我是元。', '先看一下 ', '这个任务 ', '再给你结果', '。'];
  const full = chunks.join('');
  const froms = [0, full.indexOf('先看'), full.indexOf('再给')];
  const since = { seq: 0, local: [] };
  const stream: Stream = { turnId: 'turn-render', chunks, length: full.length, parts: froms.map(from => ({ from, since })) };
  froms.forEach((from, part) => {
    const to = froms[part + 1] ?? full.length;
    const html = renderToStaticMarkup(createElement(StreamText, { name: '元', stream, full, part }));
    const shown = html.replace(/<[^>]*>/g, '').replace(/^元：/, '');
    expect(shown).toBe(full.slice(from, to).trim());
  });
});
