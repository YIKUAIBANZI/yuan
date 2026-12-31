import { join } from 'node:path';
import { expect, test } from 'vitest';
import { consolidate } from '../../src/memory/consolidate.ts';
import { startLane } from '../../src/memory/lane.ts';
import { memoryFixture } from '../memory-fixture.ts';
import { product } from './kit.ts';
import { platform } from '../../src/platform/index.ts';


const CHANNELS = [undefined, 'telegram', 'schedule:晨报', 'schedule:intro'];
const TAILS = [...product(['user'] as const, CHANNELS, [false]), ...product(['assistant'] as const, CHANNELS, [false, true])];

/** 流水里只有这一条时：手动整理怎么回话，整理自己又拿到几条。夹具起仓库太慢，几种情况共用一个，每次把流水挪空。 */
async function tail(f: ReturnType<typeof memoryFixture>, [type, channel, proactive]: typeof TAILS[number], i: number) {
  if (i) platform.files.rename(join(f.dataDir, 'archive'), join(f.dataDir, `archive-${i}`));
  f.ledger.db.prepare('DELETE FROM consolidation_runs').run();
  if (type === 'user') f.writer.user('一句话', 'thr-main', channel);
  else f.writer.assistant('一句话', 'turn-1', ['in-1'], 'thr-main', channel, proactive);
  const lane = startLane({ ...f, env: { YUAN_TEST_KEY: 'fake' }, intervalMs: 2_000_000_000, online: async () => true, jobs: {} });
  const answer = await lane.consolidateNow();
  await lane.stop();
  f.fake.plan.length = 0;
  f.fake.plan.push({ text: '{"actions":[]}' });
  const batch = (await consolidate({ ...f, env: { YUAN_TEST_KEY: 'fake' }, variant: 'purpose' })).eventIds.length;
  return { started: answer.status === 'started', batch };
}

test('手动整理说开始了，就一定有东西可整理', async () => {
  const wrong: string[] = [];
  let empty = 0;
  const f = memoryFixture();
  f.writer.ensureMemoryRepo();
  for (const [i, c] of TAILS.entries()) {
    const { started, batch } = await tail(f, c, i);
    if (!batch) empty++;
    if (started !== batch > 0) wrong.push(c.join('/'));
  }
  expect({ cases: TAILS.length, empty }).toEqual({ cases: 12, empty: 6 });
  expect(wrong).toEqual([]);
});
