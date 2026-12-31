import { expect, test, vi } from 'vitest';
import { consolidate } from '../../src/memory/consolidate.ts';
import { parseMemory } from '../../src/memory/format.ts';
import { present } from '../helpers.ts';
import { memoryFixture } from '../memory-fixture.ts';
import { SLOW } from '../slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
function setup() {
  const f = memoryFixture(); f.writer.ensureMemoryRepo();
  const said = f.writer.user('旧话'); const fresh = f.writer.user('新话');
  const mine = f.writer.assistant('我的建议', 't', [said.event_id]);
  const seed = (text: string) => f.writer.editMemory('profile.md', () => [{ type: 'add', section: '档案', status: 'stated', text, src: [said.event_id], at: '2026-11-07' }], { by: 'yuan', message: 'seed', srcEventIds: [said.event_id] }).itemIds[0] as string;
  const run = async (actions: unknown[]) => {
    f.fake.plan.push({ text: JSON.stringify({ actions }) });
    return consolidate({ ...f, variant: 'purpose', env: { YUAN_TEST_KEY: 'fake' } });
  };
  const items = () => parseMemory(f.writer.readMemory('profile.md').text).items;
  const swap = (id: string, text: string) => ({ op: 'supersede', id, replacement: { kind: 'state', file: 'profile.md', section: '档案', status: 'stated', text, src: [fresh.event_id] } });
  return { ...f, said, fresh, mine, seed, run, items, swap };
}
type Items = ReturnType<typeof parseMemory>['items'];
/** 顺着取代链走到头；绕回来或指空就是 null。 */
const end = (items: Items, from: Items[number]) => {
  const seen = new Set<string>(); let at: Items[number] | undefined = from;
  while (at?.supersededBy) { if (seen.has(at.id ?? '')) return null; seen.add(at.id ?? ''); const next: string = at.supersededBy; at = items.find(i => i.id === next); }
  return at ?? null;
};

test('只取代一次时，旧条藏起来、新说法可见', async () => {
  const f = setup(); const a = f.seed('住北京');
  expect((await f.run([f.swap(a, '住上海')])).status).toBe('ok');
  expect(f.items().map(i => [i.text, !!i.supersededBy])).toEqual([['住北京', true], ['住上海', false]]);
  expect(end(f.items(), present(f.items()[0]))?.text).toBe('住上海');
});

test('两条互换说法的整理过后，取代链不成环', async () => {
  const f = setup(); const a = f.seed('住北京'); const b = f.seed('住上海');
  expect((await f.run([f.swap(a, '住上海'), f.swap(b, '住北京')])).status).toBe('ok');
  expect(f.items().map(i => end(f.items(), i)?.text ?? null)).not.toContain(null);
});

test('同一批里被取代的条目不会又活过来', async () => {
  const f = setup(); const a = f.seed('住北京');
  expect((await f.run([f.swap(a, '住上海'), { op: 'update', id: a, text: '住北京朝阳', src: [f.fresh.event_id] }])).status).toBe('ok');
  expect(f.items().find(i => i.id === a)?.supersededBy).toBeDefined();
});

test('同一批里又说回旧说法时，它仍然看得见', async () => {
  const f = setup(); const a = f.seed('住北京');
  expect((await f.run([f.swap(a, '住上海'), { op: 'add', kind: 'state', file: 'profile.md', section: '档案', status: 'stated', text: '住北京', condition: null, src: [f.fresh.event_id] }])).status).toBe('ok');
  expect(f.items().filter(i => !i.supersededBy).map(i => i.text)).toContain('住北京');
});

