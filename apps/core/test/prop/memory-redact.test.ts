import { expect, test } from 'vitest';
import { redact } from '../../src/memory/redact.ts';
import { forAll, type Draw } from './kit.ts';

const UPPER = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ']; const LOWER = [...'abcdefghijklmnopqrstuvwxyz']; const DIGIT = [...'0123456789'];
const chars = (d: Draw, from: string[], n: number) => Array.from({ length: n }, () => d.pick(from)).join('');
const random = (d: Draw) => Array.from({ length: d.int(32, 48) }, () => d.pick(d.pick([UPPER, LOWER, DIGIT]))).join('');
const shapes: ((d: Draw) => string)[] = [
  d => `sk-${chars(d, DIGIT, 4)}${chars(d, LOWER, 20)}`,
  d => `AKIA${chars(d, [...UPPER, ...DIGIT], 16)}`,
  d => `ghp_${chars(d, [...LOWER, ...DIGIT], 30)}`,
  d => `xoxb-${chars(d, DIGIT, 10)}`,
];

test('各类密钥样本用空格隔开时，脱敏一次就干净', async () => {
  let runs = 0;
  await forAll(d => d.list(x => x.bool() ? random(x) : x.pick(shapes)(x), 1, 4).join(' '), text => {
    runs++; const once = redact(text).text;
    expect(redact(once)).toEqual({ text: once, hits: [] });
  });
  expect(runs).toBe(300);
});

test.fails('密钥彼此紧挨着时，脱敏一次后再认不出任何密钥', async () => {
  await forAll(d => random(d) + d.pick(shapes)(d), text => {
    const once = redact(text).text;
    expect(redact(once).text).toBe(once);
  });
});
