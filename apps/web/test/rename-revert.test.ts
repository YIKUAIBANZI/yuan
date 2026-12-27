import { expect, it, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('./intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { useConversations } from '../src/conversations.ts';
import { renderHook } from './intro-harness.ts';

const row = (id: string, title: string, position: number) => ({ id, kind: 'agent', title, parent: null, pinned: false, position, last: null, agent: null, bot: null });

it('改名、换位没送到：列表退回原样，抛出一句人话', async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
  let up = true;
  const read = async () => { if (!up) throw new TypeError('Failed to fetch'); return new Response(JSON.stringify({ conversations: [row('a', '甲', 0), row('b', '乙', 1)], agents: [] })); };
  const convs = renderHook(() => useConversations(read));
  await convs.result.refresh();
  const loaded = convs.result.list;
  expect(loaded.map(c => c.title)).toEqual(['甲', '乙']);
  up = false;
  await expect(convs.result.patch('a', { title: '新名字' })).rejects.toThrow('修改失败，未连接到元');
  expect(convs.result.list).toEqual(loaded);
  await expect(convs.result.place('b', false, 0)).rejects.toThrow('修改失败');
  expect(convs.result.list).toEqual(loaded);
  vi.unstubAllGlobals();
});
