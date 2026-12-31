import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { consolidate } from '../../src/memory/consolidate.ts';
import { parseMemory } from '../../src/memory/format.ts';
import { memoryFixture } from '../memory-fixture.ts';
import { forAll } from './kit.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const STATUS = ['stated', 'confirmed', 'proposed', 'clue', 'external'] as const;

test('任意写入、改写、取代、整理之后，元写的亲口说和已确认条目只挂主人的话', async () => {
  const f = memoryFixture(); f.writer.ensureMemoryRepo();
  const w = f.writer;
  const owner = () => w.user('主人的话').event_id;
  const first = owner();
  const others = [w.assistant('元的话', 't', [first]).event_id, w.toolSummary('工具摘要', 't', 'op').event_id, w.taskEvent('工人事件', 'worker:one', 'ticket').event_id];
  const pool = [first, owner(), ...others];
  /** 神谕自己读盘认来源。 */
  const root = join(f.dataDir, 'archive');
  const owners = () => new Set(readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(n => n.endsWith('.jsonl'))
    .flatMap(n => readFileSync(join(root, n), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l) as { type: string; actor: string; event_id: string }))
    .filter(e => e.type === 'user_message' && e.actor === 'banz').map(e => e.event_id));
  const items = () => parseMemory(w.readMemory('profile.md').text).items;
  const seen = { mixedAccepted: 0, mixedRefused: 0, consolidated: 0, settled: 0 }; let n = 0;
  await forAll(d => d.list(x => ({ via: x.pick(['writer', 'writer', 'writer', 'writer', 'consolidate'] as const), op: x.pick(['add', 'add', 'supersede', 'supersede', 'update'] as const), status: x.pick([...STATUS, 'stated', 'confirmed'] as const), src: x.list(y => y.int(0, 2) > 0 ? y.int(0, 1) : y.int(2, pool.length - 1), 1, 2), at: x.int(0, 20), word: x.int(0, 3) }), 5, 7), async steps => {
    const example = n++;
    for (const s of steps) {
      const src = [...new Set(s.src.map(i => pool[i] as string))];
      const mixed = src.some(id => others.includes(id));
      const claims = s.status === 'stated' || s.status === 'confirmed';
      const text = `例${example}词${s.word}`;
      const live = items().filter(i => !i.supersededBy);
      const target = live[s.at % Math.max(1, live.length)];
      const op = target ? s.op : 'add';
      if (s.via === 'consolidate') {
        owner();
        const next = { kind: 'state', file: 'profile.md', section: '档案', status: s.status, text, condition: null, src };
        const action = op === 'add' ? { op, ...next } : op === 'update' ? { op, id: target?.id, text, condition: null, src } : { op, id: target?.id, replacement: next };
        f.fake.plan.length = 0; f.fake.plan.push({ text: JSON.stringify({ actions: [action] }) });
        if ((await consolidate({ ...f, variant: 'purpose', env: { YUAN_TEST_KEY: 'fake' } })).status === 'ok') seen.consolidated++;
      } else {
        try {
          w.editMemory('profile.md', () => op === 'add' ? [{ type: 'add', section: '档案', status: s.status, text, src, at: '2026-11-07' }]
            : op === 'update' ? [{ type: 'update', id: target?.id as string, status: s.status, text, src }]
              : [{ type: 'add', id: `Z${example}X${seen.mixedAccepted}X${items().length}`, section: '档案', status: s.status, text, src, at: '2026-11-07' }, { type: 'supersede', id: target?.id as string, by: `Z${example}X${seen.mixedAccepted}X${items().length}` }],
          { by: 'yuan', message: 'm', srcEventIds: src });
          if (mixed && claims) seen.mixedAccepted++;
        } catch { if (mixed && claims) seen.mixedRefused++; }
      }
      const said = owners();
      for (const item of items().filter(i => i.status === 'stated' || i.status === 'confirmed')) {
        seen.settled++;
        expect(item.src.length).toBeGreaterThan(0);
        expect(item.src.filter(id => !said.has(id)), `${item.status} ${item.text}`).toEqual([]);
      }
    }
  }, { runs: 4, seed: 7 });
  expect(seen.mixedRefused).toBeGreaterThan(2);
  expect(seen.consolidated).toBeGreaterThan(1);
  expect(seen.settled).toBeGreaterThan(15);
});
