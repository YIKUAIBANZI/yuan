import { expect, it } from 'vitest';
import { marked } from '../src/message-search.tsx';

it('命中的词都标出来，大小写不管，原样的字不变', () => {
  expect(marked('Kimi 和 kimi', 'kimi')).toEqual([{ text: 'Kimi', hit: true }, { text: ' 和 ', hit: false }, { text: 'kimi', hit: true }]);
  expect(marked('没有', '别的')).toEqual([{ text: '没有', hit: false }]);
});
