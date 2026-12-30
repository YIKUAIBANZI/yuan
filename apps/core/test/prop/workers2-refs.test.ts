import { expect, it } from 'vitest';
import { forAll } from './kit.ts';
import { play, steps, world } from './workers2-refs-rig.ts';

it('票因分支停下，当且仅当工人自己动了本单分支以外的引用', async () => {
  const seen = { stopped: 0, passed: 0, both: 0 };
  await forAll(steps, (list) => {
    const { drift, mine, theirs } = play(world(), list, true);
    expect(drift.length > 0, `工人动了 ${mine}，停在 ${drift}`).toBe(mine.length > 0);
    expect(drift.filter((x) => x.startsWith('refs/')).sort()).toEqual(mine.filter((x) => x.startsWith('refs/')));
    if (mine.length) seen.stopped++; else seen.passed++;
    if (theirs.length && !mine.length) seen.both++;
  }, { runs: 14 });
  expect(Math.min(seen.stopped, seen.passed, seen.both)).toBeGreaterThan(1);
}, 90_000);
