import { expect, test, vi } from 'vitest';
import { consolidate } from '../../src/memory/consolidate.ts';
import { parseMemory } from '../../src/memory/format.ts';
import { memoryFixture } from '../memory-fixture.ts';
import { everyOne, product } from './kit.ts';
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

const SPACE = ['', ' ', '\n', '\t', '　'];
test('改写和取代指到的 id，带不带 m: 前缀和首尾空白都是同一行；认不得的 id 整批拒绝', async () => {
  const f = setup(); const said = f.writer.user('旧').event_id;
  const forms = [...product(['', 'm:'], SPACE, SPACE, ['update', 'supersede'])];
  const ids = f.writer.editMemory('profile.md', () => forms.map((_, i) => ({ type: 'add' as const, section: '档案', status: 'stated' as const, text: `原${i}号`, src: [said], at: '2026-11-07' })), { by: 'yuan', message: 'seed', srcEventIds: [said] }).itemIds;
  const fresh = [f.writer.user('新').event_id];
  const actions = forms.map(([prefix, before, after, op], i) => {
    const id = `${before}${prefix}${ids[i]}${after}`;
    return op === 'update' ? { op, id, text: `改${i}号`, condition: null, src: fresh } : { op, id, replacement: add(`换${i}号`, fresh) };
  });
  expect((await f.run(actions)).status).toBe('ok');
  const after = new Map(f.items().map(i => [i.id, i]));
  expect(everyOne(forms.keys(), i => {
    if (forms[i]?.[3] === 'update') expect(after.get(ids[i])?.text).toBe(`改${i}号`);
    else expect(after.get(after.get(ids[i])?.supersededBy)?.text).toBe(`换${i}号`);
  })).toBe(100);
  const before = f.writer.readMemory('profile.md').text;
  const real = ids[0] as string;
  const bad = [`m:m:${real}`, `m: ${real}`, `${real}0`, 'm:'];
  const cases = [...product(bad, ['update', 'supersede'])];
  expect(cases).toHaveLength(8);
  for (const [id, op] of cases) {
    f.writer.user('再来');
    const action = op === 'update' ? { op, id, text: '不该写进去', src: fresh } : { op, id, replacement: add('不该写进去', fresh) };
    expect((await f.run([action])).status, JSON.stringify(id)).toBe('failed');
    expect(f.writer.readMemory('profile.md').text).toBe(before);
  }
});

test('整理看到的原料只有主人自己发的话和元被动回的话', async () => {
  const f = setup(); const w = f.writer;
  const channels = [undefined, 'web', 'telegram', 'weixin', 'feishu', 'whatsapp', 'schedule:晨报', 'schedule:提醒'];
  const made: { marker: string; id: string; wanted: boolean }[] = []; let n = 0;
  const keep = (wanted: boolean, say: (marker: string) => { event_id: string }) => { const marker = `记号${n++}。`; made.push({ marker, id: say(marker).event_id, wanted }); };
  for (const c of channels) keep(!c?.startsWith('schedule:'), m => w.user(m, 'thr-main', c));
  for (const [c, proactive] of product(channels, [undefined, true])) keep(!proactive, m => w.assistant(m, 't', ['x'], 'thr-main', c, proactive));
  keep(false, m => w.toolSummary(m, 't', 'op'));
  keep(false, m => w.taskEvent(m, 'worker:one', 'ticket'));
  keep(false, m => w.memoryChange({ actor: 'yuan', text: m, file: 'profile.md', item_ids: [], commit: 'c', src_event_ids: [] }));
  const result = await f.run([]);
  expect(result.status).toBe('ok');
  const prompt = f.fake.requests.at(-1)?.body ?? '';
  expect(everyOne(made, e => {
    expect(prompt.includes(e.marker), e.marker).toBe(e.wanted);
    expect(result.eventIds.includes(e.id), e.marker).toBe(e.wanted);
  })).toBe(27);
  expect(made.filter(e => e.wanted)).toHaveLength(14);
});

