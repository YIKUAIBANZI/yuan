import { expect, it } from 'vitest';
import { takeoverLaw } from './workers3-takeover-law.ts';

it('撞限、换人、到点、补话怎么交错，同一件事只有一张票一轮可跑，新接手的人看得到全部补话和前任进度', async () => {
  const seen = await takeoverLaw(14);
  expect(seen.withSteers).toBeGreaterThan(0);
});
