// D26① 红线：只有 Banz 的 user_message 算"亲口说"。元的回复（含第 130 条守卫改写文本）、
// 工具摘要、工人事件永远不能成为 stated/confirmed 的来源；Writer、整理器、recall 三处都要守住。
import { expect, it } from 'vitest';
import { consolidate } from '../src/memory/consolidate.ts';
import { MemoryRejected } from '../src/memory/writer.ts';
import { isBanzSaid, readArchive } from '../src/memory/archive.ts';
import { parseMemory } from '../src/memory/format.ts';
import { memoryTools } from '../src/agent/tools/memory.ts';
import { memoryFixture } from './memory-fixture.ts';
import { present } from './helpers.ts';

const GUARD = '还没停，要停哪一单？';
const meta = { by: 'yuan' as const, message: '记录', srcEventIds: [] as string[] };
const add = (text: string, src: string[], status: 'stated' | 'confirmed' | 'proposed') => ({ type: 'add' as const, section: '状态', status, text, src, at: '2026-11-08' });

function sources() {
  const f = memoryFixture(); f.writer.ensureMemoryRepo();
  const said = f.writer.user('外贸停了，不弄了。');
  const guard = f.writer.assistant(`「外贸${GUARD}」`, 'turn-guard', [said.event_id]);
  const tool = f.writer.toolSummary('{"tool":"remember","ok":true}', 'turn-guard', 'op-1');
  const worker = f.writer.taskEvent('工人说外贸停了', 'worker:a:1', 'ticket');
  return { f, said, guard, tool, worker };
}

it('isBanzSaid 只认 type=user_message 且 actor=banz', () => {
  const { f, said, guard, tool } = sources();
  const events = new Map(readArchive(f.dataDir, 'mac').map(e => [e.event_id, e]));
  expect(isBanzSaid(events.get(said.event_id))).toBe(true);
  for (const id of [guard.event_id, tool.event_id]) expect(isBanzSaid(events.get(id))).toBe(false);
  expect(isBanzSaid({ type: 'user_message', actor: 'yuan' })).toBe(false);
  expect(isBanzSaid({ type: 'assistant_message', actor: 'banz' })).toBe(false);
  expect(isBanzSaid(undefined)).toBe(false);
});

it.each(['stated', 'confirmed'] as const)('Writer：%s 的来源只要混进一条非 Banz 原话就拒绝，文件不变', status => {
  const { f, said, guard, tool, worker } = sources();
  const before = f.writer.readMemory('profile.md');
  for (const bad of [[guard.event_id], [said.event_id, guard.event_id], [said.event_id, tool.event_id], [said.event_id, worker.event_id]])
    expect(() => f.writer.editMemory('profile.md', () => [add('外贸停了', bad, status)], meta)).toThrow(new MemoryRejected('needs_owner_source'));
  expect(f.writer.readMemory('profile.md')).toEqual(before);
  expect(f.writer.editMemory('profile.md', () => [add('外贸停了', [said.event_id], status)], meta).itemIds).toHaveLength(1);
  // proposed 可以引用元自己的话，那本来就是元的建议。
  expect(f.writer.editMemory('profile.md', () => [add('元的建议', [guard.event_id], 'proposed')], meta).itemIds).toHaveLength(1);
});

it('Writer：update 晋升为 confirmed 时，来源只留 Banz 原话，守卫改写那条被剥掉', () => {
  const { f, said, guard } = sources();
  const id = f.writer.editMemory('profile.md', () => [add('外贸停了', [guard.event_id], 'proposed')], meta).itemIds[0] ?? '';
  f.writer.editMemory('profile.md', () => [{ type: 'update', id, status: 'confirmed' }], { ...meta, srcEventIds: [said.event_id] });
  expect(parseMemory(f.writer.readMemory('profile.md').text).items.find(i => i.id === id)).toMatchObject({ status: 'confirmed', src: [said.event_id] });
  // 没有任何 Banz 原话时仍拒绝晋升。
  const other = f.writer.editMemory('profile.md', () => [add('另一条建议', [guard.event_id], 'proposed')], meta).itemIds[0] ?? '';
  expect(() => f.writer.editMemory('profile.md', () => [{ type: 'update', id: other, status: 'stated' }], meta)).toThrow(new MemoryRejected('needs_owner_source'));
});

it('整理器：stated 候选只引用守卫改写文本时降为 proposed；混合来源时只留 Banz 原话', async () => {
  const { f, said, guard } = sources();
  const candidate = (text: string, src: string[]) => ({ op: 'add', kind: 'state', file: 'profile.md', section: '状态', status: 'stated', text, condition: null, src });
  f.fake.plan.push({ text: JSON.stringify({ actions: [candidate(GUARD, [guard.event_id]), candidate('外贸停了，不弄了', [said.event_id, guard.event_id])] }) });
  expect(await consolidate({ ...f, variant: 'purpose', env: { YUAN_TEST_KEY: 'fake' } })).toMatchObject({ status: 'ok' });
  const items = parseMemory(f.writer.readMemory('profile.md').text).items;
  expect(items.find(i => i.text === GUARD)).toMatchObject({ status: 'proposed', src: [guard.event_id] });
  expect(items.find(i => i.text === '外贸停了，不弄了')).toMatchObject({ status: 'stated', src: [said.event_id] });
  for (const item of items.filter(i => i.status === 'stated' || i.status === 'confirmed')) expect(item.src).not.toContain(guard.event_id);
});

it('recall：只有 Banz 原话标 owner_said=true，守卫改写的元回复标 false；说明里写清不能当原话引用', async () => {
  const { f, said, guard } = sources();
  const tools = memoryTools({ dataDir: f.dataDir, ledger: f.ledger, writer: f.writer, turnId: 't', batch: [] });
  const recall = present(tools.find(t => t.name === 'recall'));
  const { matches } = (await recall.execute('r', { query: '外贸' })).details as { matches: { event_id: string; type: string; owner_said: boolean }[] };
  expect(matches.find(m => m.event_id === said.event_id)).toMatchObject({ type: 'user_message', owner_said: true });
  expect(matches.find(m => m.event_id === guard.event_id)).toMatchObject({ type: 'assistant_message', owner_said: false });
  expect(recall.description).toContain('owner_said=true');
  expect(recall.description).toContain('不能说成主人说的');
});
