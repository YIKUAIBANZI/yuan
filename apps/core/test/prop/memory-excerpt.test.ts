import { expect, test } from 'vitest';
import { excerpt } from '../../src/memory/search-index.ts';
import { forAll, type Draw } from './kit.ts';

const PIECES = ['a', 'A', 'b', 'Z', ' ', '，', '中', '文', '外贸', '😀', '👨‍👩‍👧', '𠮷', '1'];
const LONG = ['前面很长的一段话', '😀😀😀😀😀', 'abcdefghij'];
const flip = (s: string) => [...s].map((c) => c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()).join('');

function sample(d: Draw, pieces: readonly string[]) {
  const before = d.text([...pieces, ...LONG], 20);
  const hit = d.pick(pieces) + d.text(pieces, 8);
  return { text: before + hit + d.text([...pieces, ...LONG], 20), query: d.bool() ? flip(hit) : hit };
}
function check({ text, query }: { text: string; query: string }) {
  const out = excerpt(text, query);
  const chars = [...out];
  expect(chars.length).toBeLessThanOrEqual(60);
  // 按原文的字数：小写串里的位置会因为 İ 变长而多数。
  const at = chars.findIndex((_, i) => chars.slice(i).join('').toLowerCase().startsWith(query.toLowerCase()));
  expect(at, '摘要里没有命中的词').toBeGreaterThanOrEqual(0);
  expect(at).toBeLessThanOrEqual(11);
  expect(text.replace(/^/, '…')).toContain(out.replace(/^…/, ''));
}

test('任意文本和命中词，摘要里都有这个词，前面最多十一个字，总共最多六十个字', async () => {
  let deep = 0;
  await forAll((d) => sample(d, PIECES), (s) => {
    if ([...s.text.slice(0, s.text.toLowerCase().indexOf(s.query.toLowerCase()))].length > 10) deep++;
    check(s);
  }, { runs: 800 });
  expect(deep).toBeGreaterThan(400);
});

test('前面有转小写会变长的字母（İ × 二十个）时，命中的词照样在摘要里', () => {
  check({ text: `${'İ'.repeat(20)}needle${'x'.repeat(100)}`, query: 'needle' });
});
