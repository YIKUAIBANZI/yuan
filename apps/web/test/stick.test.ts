import { expect, it } from 'vitest';
import { nextPinned } from '../src/stick.ts';

const SLACK = 48;

it('往上翻了哪怕一点，贴着底的立刻松开', () => {
  expect(nextPinned(true, true, 10, SLACK)).toBe(false);
});

it('往上但人还在最底上（内容变短被夹回、橡皮筋回弹）：保持原状态', () => {
  expect(nextPinned(true, true, 0, SLACK)).toBe(true);
  expect(nextPinned(true, true, 1, SLACK)).toBe(true);
  expect(nextPinned(false, true, 0, SLACK)).toBe(false);
});

it('往下回到底边附近，重新贴住', () => {
  expect(nextPinned(false, false, 20, SLACK)).toBe(true);
  expect(nextPinned(false, false, 0, SLACK)).toBe(true);
});

it('往下但还离得远，不贴', () => {
  expect(nextPinned(false, false, 300, SLACK)).toBe(false);
  expect(nextPinned(false, false, SLACK, SLACK)).toBe(false);
});
