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

it('别的对话的最后一句：汇报换成气泡里那句，主人回某句的只露自己说的', async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
  const said = (id: string, position: number, text: string, mine: boolean) => ({ ...row(id, id, position), last: { text, at: '2026-12-30T00:00:00Z', mine } });
  const read = async () => new Response(JSON.stringify({ agents: [], conversations: [
    said('a', 0, '1 个任务：下载页 失败了。', false), said('b', 1, '\n> 「下载页」：按时间排了。\n\n改成按名称', true)] }));
  const convs = renderHook(() => useConversations(read, ['下载页']));
  await convs.result.refresh();
  expect(convs.result.list.map(c => c.last?.text)).toEqual(['下载页 未完成。', '改成按名称']);
  vi.unstubAllGlobals();
});
