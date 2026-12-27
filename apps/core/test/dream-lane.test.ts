// 夜里消化：主人闲下来之后，lane 按固定顺序跑登记的任务。
import { expect, it } from 'vitest';
import type { DreamJobFn } from '../src/dream/types.ts';
import { dreamJobs, startLane } from '../src/memory/lane.ts';
import { memoryFixture } from './memory-fixture.ts';

const DAY = 86_400_000;
// 流水按真实时钟写；车道的钟可以拨到之后，拨过 idle 就是「闲够了」。
function setup(shift = DAY) {
  const f = memoryFixture(); f.writer.user('默认中文');
  const clock = { shift };
  const ran: string[] = [];
  const job = (name: string, extra?: () => void): DreamJobFn => async () => { ran.push(name); extra?.(); return { status: 'ok', changes: 1, lines: [`${name} 做了`] }; };
  const start = (jobs: Parameters<typeof startLane>[0]['jobs']) => startLane({ ...f, env: { YUAN_TEST_KEY: 'fake' }, online: async () => true, now: () => new Date(Date.now() + clock.shift), intervalMs: 3_600_000, jobs });
  return { f, clock, ran, job, start };
}
const learned = (f: ReturnType<typeof memoryFixture>) => f.ledger.db.prepare('SELECT kind,artifact,action FROM learned').all() as { kind: string; artifact: string; action: string }[];

it('闲够了，一拍里按固定顺序跑登记的任务', async () => {
  const { ran, job, start } = setup();
  const lane = start({ skills: job('skills'), taste: job('taste'), consolidate: job('consolidate') });
  await lane.tick(); await lane.stop();
  expect(ran).toEqual(['consolidate', 'taste', 'skills']);
});

it('主人刚说过话，不闲，一件任务都不跑', async () => {
  const { ran, job, start } = setup(0);
  const lane = start({ taste: job('taste'), consolidate: job('consolidate') });
  await lane.tick(); await lane.stop();
  expect(ran).toEqual([]);
});

it('口味当天跑过一次，再来一拍不再跑；第二天再跑', async () => {
  const { clock, ran, job, start } = setup();
  const lane = start({ taste: job('taste') });
  await lane.tick(); await lane.tick();
  expect(ran).toEqual(['taste']);
  clock.shift = 3 * DAY; await lane.tick(); await lane.stop();
  expect(ran).toEqual(['taste', 'taste']);
});

it('一件任务跑着主人来了话：这件跑完，后面的不跑', async () => {
  const { f, ran, job, start } = setup();
  const lane = start({ consolidate: job('consolidate', () => { f.writer.user('等一下，我有事'); }), taste: job('taste'), skills: job('skills') });
  await lane.tick(); await lane.stop();
  expect(ran).toEqual(['consolidate']);
});

const addPref = (src: string) => ({ actions: [{ op: 'add', kind: 'preference', file: 'preferences.md', section: '偏好', status: 'stated', text: '回复请用中文', condition: null, src: [src] }] });

it('整理真改了记忆：学到的多一行 memory_consolidated，指向那次提交', async () => {
  const { f, start } = setup();
  const u = f.writer.user('回复请用中文'); f.config.memory.consolidate_daily_max = 3;
  f.fake.plan.push({ text: JSON.stringify(addPref(u.event_id)) });
  const lane = start({ consolidate: dreamJobs.consolidate });
  await lane.tick(); await lane.stop();
  const commit = f.git('log', '-1', '--format=%H', '--', 'preferences.md').trim();
  expect(learned(f)).toEqual([{ kind: 'memory_consolidated', artifact: `memory:${commit}`, action: 'undo' }]);
});

it('整理跑了但什么都没改：不记学到的', async () => {
  const { f, start } = setup(); f.config.memory.consolidate_daily_max = 3;
  f.fake.plan.push({ text: JSON.stringify({ actions: [] }) });
  const lane = start({ consolidate: dreamJobs.consolidate });
  await lane.tick(); await lane.stop();
  expect(f.fake.requests).toHaveLength(1);
  expect(learned(f)).toEqual([]);
});

it('手动整理只跑整理，不跑别的任务', async () => {
  const { f, ran, job, start } = setup(); f.config.memory.consolidate_daily_max = 3;
  const lane = start({ consolidate: job('consolidate'), taste: job('taste'), skills: job('skills') });
  expect((await lane.consolidateNow()).status).toBe('started');
  await lane.stop();
  expect(ran).toEqual(['consolidate']);
});
