import { expect, test } from 'vitest';
import { search } from './ledger-inv2-space.ts';

test('从刚派工起四步内：每票至多一轮在跑，排队的轮次恰有一条开工动作，续跑至多两次', () => {
  expect(search([], 4).states).toBeGreaterThan(60);
});

test('从工人在跑起三步内同样成立', () => {
  expect(search(['开工'], 3).states).toBeGreaterThan(50);
});

