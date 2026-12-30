import { expect, it } from 'vitest';
import { forAll } from './kit.ts';
import { OTHERS, play, world } from './workers2-refs-rig.ts';

it('查不出谁动的时候，只放过同仓库别的票的分支，其余变化都算', async () => {
  const seen = { peer: 0, foreign: 0, other: 0 };
  await forAll((d) => d.list(() => ({ mine: false, kind: d.pick(OTHERS), round: 1 }), 1, 4), (list) => {
    const { drift, theirs } = play(world(), list, false);
    const want = theirs.filter((x) => x !== 'refs/heads/yuan/peer');
    expect(drift.length > 0).toBe(want.length > 0);
    expect(drift.filter((x) => x.startsWith('refs/')).sort()).toEqual(want.filter((x) => x.startsWith('refs/')));
    if (theirs.includes('refs/heads/yuan/peer')) seen.peer++;
    if (theirs.includes('refs/heads/yuan/foreign')) seen.foreign++;
    if (want.length) seen.other++;
  }, { runs: 18 });
  expect(Math.min(seen.peer, seen.foreign, seen.other)).toBeGreaterThan(1);
}, 90_000);
