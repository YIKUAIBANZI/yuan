import { expect, test, vi } from 'vitest';
import { consolidate } from '../../src/memory/consolidate.ts';
import { parseMemory } from '../../src/memory/format.ts';
import { memoryFixture } from '../memory-fixture.ts';
import { forAll } from './kit.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
function setup() {
  const f = memoryFixture(); f.writer.ensureMemoryRepo();
  const run = async (actions: unknown[]) => {
    f.fake.plan.length = 0; f.fake.plan.push({ text: JSON.stringify({ actions }) });
    return consolidate({ ...f, variant: 'purpose', env: { YUAN_TEST_KEY: 'fake' } });
  };
  const items = (file = 'profile.md') => parseMemory(f.writer.readMemory(file).text).items;
  return { ...f, run, items };
}
const add = (text: string, src: string[], extra: object = {}) => ({ op: 'add', kind: 'state', file: 'profile.md', section: '档案', status: 'stated', text, condition: null, src, ...extra });

type Status = 'stated' | 'confirmed' | 'proposed';
test('有主人原话的 confirmed 写入让建议转正，定下的条目不会退回建议', async () => {
  const f = setup(); let n = 0; const seen = { promoted: 0, kept: 0, unsourced: 0 };
  await forAll(d => d.list(x => ({ op: x.pick(['add', 'add', 'supersede'] as const), word: x.int(0, 1), other: x.int(0, 1), basis: x.pick([['proposed', true], ['proposed', false], ['stated', true], ['confirmed', true], ['confirmed', true], ['stated', false], ['confirmed', false]] as const) }), 4, 5), async steps => {
    const example = n++;
    const word = (i: number) => `例${example}词${i}`;
    /** 神谕：看得见的条目，文字 → 状态。 */
    const model = new Map<string, Status>();
    for (const step of steps) {
      const [status, said] = step.basis;
      const owner = f.writer.user('好').event_id;
      const mine = f.writer.assistant('要不要', 't', [owner]).event_id;
      const effective: Status = said ? status : 'proposed';
      if (!said && status !== 'proposed') seen.unsourced++;
      const next = add(word(step.word), [said ? owner : mine], { status });
      const old = f.items().find(i => !i.supersededBy && i.text === word(step.other));
      const had = model.get(word(step.word));
      const replace = step.op === 'supersede' && old;
      // 已经定下的，没有主人原话取代不了，那条新说法也不留。
      if (!(replace && !said && old.status !== 'proposed')) {
        if (had && had !== 'proposed') seen.kept++;
        if (had === 'proposed' && effective !== 'proposed') { seen.promoted++; model.set(word(step.word), effective); }
        if (!had) model.set(word(step.word), effective);
        if (replace && step.other !== step.word) model.delete(word(step.other));
      }
      expect((await f.run([replace ? { op: 'supersede', id: old.id, replacement: next } : next])).status).toBe('ok');
      const got = f.items().filter(i => !i.supersededBy && i.text.startsWith(`例${example}词`)).map(i => [i.text, i.status]);
      expect(got.sort()).toEqual([...model].sort());
    }
  }, { runs: 3 });
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(1);
});
