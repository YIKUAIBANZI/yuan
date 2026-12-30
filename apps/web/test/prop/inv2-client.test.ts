import { afterEach, beforeEach, expect, it, test, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('../intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { bootstrapPaths, MAIN_CONV, type PanelSnapshot } from '@yuan/shared';
import { renderHook } from '../intro-harness.ts';
import { FakeSource, source, stubBoard } from '../board-harness.ts';
import { useChat } from '../../src/board/use-chat.ts';
import { useCoreData } from '../../src/board/use-core-data.ts';
import { createBoot } from '../../src/boot.ts';
import { useChatIO } from '../../src/chat-io.ts';
import { useComposerCommands } from '../../src/composer-commands.ts';
import { taskPanelUpdated } from '../../src/task-panel-events.ts';
import { TaskPanelProvider } from '../../src/task-panel.tsx';
import { forAll } from '../../../core/test/prop/kit.ts';
import { fakeStorage } from './fake-storage.ts';

const must = <T>(v: T | undefined | null): T => { if (v === undefined || v === null) throw new Error('测试前提缺失'); return v; };
const disposers: (() => void)[] = [];
beforeEach(() => { vi.useFakeTimers(); stubBoard(); vi.stubGlobal('localStorage', fakeStorage()); });
afterEach(() => { disposers.splice(0).forEach((d) => d()); vi.unstubAllGlobals(); vi.useRealTimers(); });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const tick = async () => { await vi.advanceTimersByTimeAsync(0); };

it('看板实际请求的首屏地址和合并接口列出的逐字相同', async () => {
  const asked = new Set<string>();
  const read = async (path: string) => { asked.add(path); return json({}, 404); };
  const host = renderHook(() => { const chat = useChat(read); return useCoreData(read, null, chat); });
  disposers.push(host.unmount);
  source().onopen?.(); await tick();
  const panel = renderHook(() => TaskPanelProvider({ read, onItems: () => {}, children: null }));
  const commands = renderHook(() => useComposerCommands({ read, conv: MAIN_CONV, stamp: '', draft: '/', cursor: 1, disabled: false }));
  disposers.push(panel.unmount, commands.unmount); await tick();
  const paths = bootstrapPaths(MAIN_CONV);
  const missing = Object.entries(paths).filter(([, path]) => !asked.has(path)).map(([key]) => key);
  // 技能那份只在伙伴页里读，这里挂不到。
  expect(missing).toEqual(['skills']);
});

it('任意对话号下消息和补全的请求地址和合并接口一致', async () => {
  let other = 0;
  await forAll((d) => d.pick(['cnv-', 'bot-', '']) + d.text(['a', 'Z', '7', '-', '_'], 8), async (tail) => {
    const conv = tail || MAIN_CONV; if (conv !== MAIN_CONV) other++;
    const asked: string[] = [];
    const read = async (path: string) => { asked.push(path); return json({}, 404); };
    const io = renderHook(() => useChatIO({ read, dispatch: () => {}, known: { current: null }, arrived: { current: new Set() }, conv, warn: () => {} }));
    await io.result.refresh(); io.unmount();
    const commands = renderHook(() => useComposerCommands({ read, conv, stamp: '', draft: '/', cursor: 1, disabled: false }));
    await tick(); commands.unmount();
    expect(asked).toContain(bootstrapPaths(conv).messages);
    expect(asked).toContain(bootstrapPaths(conv).commands);
  }, { runs: 60 });
  expect(other).toBeGreaterThan(30);
});

const plan = (status: string) => ({ id: 'p', title: '清单', status, rev: 1, steps: [], revisions: [] });
/** 首屏那一次还没回来时，事件流先说清单做完了。 */
async function eventBeforeBoot(order: 'event-first' | 'boot-first') {
  let release: (() => void) | undefined;
  const net = async (path: string) => path.startsWith('/api/bootstrap')
    ? new Promise<Response>((r) => { release = () => r(json({ tasks: { tasks: [], plans: [plan('active')], worker_event_cursor: 0 } })); })
    : json({}, 404);
  const boot = createBoot(MAIN_CONV);
  const read = (path: string, init?: RequestInit) => boot.take(path, init, net) ?? net(path);
  const host = renderHook(() => { const chat = useChat(read); return useCoreData(read, boot, chat); });
  disposers.push(host.unmount);
  source().onopen?.(); await tick();
  const arrive = async () => { release?.(); await tick(); };
  const event = async () => { source().send('plan.updated', plan('done'), '1'); await tick(); };
  if (order === 'event-first') { await event(); await arrive(); } else { await arrive(); await event(); }
  expect(FakeSource.instances).toHaveLength(1);
  expect(release).toBeDefined();
  return host.result.plans.map((p) => p.status);
}

it('首屏那份先到、事件后到，看板停在事件说的状态', async () => {
  expect(await eventBeforeBoot('boot-first')).toEqual(['done']);
});

it('事件来过之后新发出的请求不再取首屏那份', async () => {
  const boot = createBoot(MAIN_CONV);
  const net = vi.fn(async () => json({}));
  boot.load(net); boot.end();
  expect(Object.values(bootstrapPaths(MAIN_CONV)).filter((path) => boot.take(path, undefined, net) !== null)).toEqual([]);
});

test.fails('事件流来过事之后，晚到的首屏那份不会盖掉事件说的状态', async () => {
  expect(await eventBeforeBoot('event-first')).toEqual(['done']);
});

it('任务面板快照任意次序到达，同一账本只收版本不降的', async () => {
  let dropped = 0; let switched = 0;
  await forAll((d) => d.list(() => ({ namespace: d.pick(['a', 'a', 'a', 'b']), rev: d.int(0, 9) }), 1, 12), async (snaps) => {
    const taken: string[] = [];
    const panel = renderHook(() => TaskPanelProvider({ read: async () => json({}, 500), onItems, children: null }));
    await tick();
    for (const [n, s] of snaps.entries()) taskPanelUpdated({ ...s, timezone: 'UTC', drops: [], items: [{ kind: 'task', id: `${n}`, pinned: false, dismissed_at: null }] } as PanelSnapshot);
    panel.unmount();
    let held: { namespace: string; rev: number } | undefined; const want: string[] = [];
    for (const [n, s] of snaps.entries()) {
      if (held && s.namespace === held.namespace && s.rev < held.rev) { dropped++; continue; }
      if (held && s.namespace !== held.namespace) switched++;
      held = s; want.push(`${n}`);
    }
    expect(taken).toEqual(want);
    function onItems(items: { id: string }[]) { taken.push(must(items[0]).id); }
  }, { runs: 200 });
  expect(dropped).toBeGreaterThan(100); expect(switched).toBeGreaterThan(50);
});
