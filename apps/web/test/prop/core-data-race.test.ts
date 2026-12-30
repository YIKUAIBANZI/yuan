import { afterEach, beforeEach, expect, it, test, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('../intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { renderHook } from '../intro-harness.ts';
import { FakeSource, source, stubBoard } from '../board-harness.ts';
import { useChat } from '../../src/board/use-chat.ts';
import { useCoreData } from '../../src/board/use-core-data.ts';
import { turnView } from '../../src/board/view.ts';
import { fakeStorage } from './fake-storage.ts';

let dispose = () => {};
beforeEach(() => { vi.useFakeTimers(); stubBoard(); vi.stubGlobal('localStorage', fakeStorage()); });
afterEach(() => { dispose(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const tick = async (ms = 0) => { await vi.advanceTimersByTimeAsync(ms); };

/** 真的 useChat + useCoreData（里面开着真的 useStream），只有 core 是假的。 */
function board(answer: (path: string) => Promise<Response> | Response | undefined) {
  const read = async (path: string) => await answer(path) ?? json({}, 404);
  const host = renderHook(() => { const chat = useChat(read); return { chat, data: useCoreData(read, null, chat) }; });
  dispose = host.unmount;
  return { get chat() { return host.result.chat; }, get data() { return host.result.data; } };
}

const plan = (status: string) => ({ id: 'p', title: '清单', status, rev: 1, steps: [], revisions: [] });
const tasks = (status: string) => ({ tasks: [], plans: [plan(status)], worker_event_cursor: 0 });

async function planRace(order: 'event-first' | 'response-first') {
  let release: (() => void) | undefined;
  const b = board((path) => path === '/api/tasks' ? new Promise<Response>((r) => { release = () => r(json(tasks('active'))); }) : undefined);
  source().onopen?.(); await tick();
  const arrive = async () => { release?.(); await tick(); };
  const event = async () => { source().send('plan.updated', plan('done'), '1'); await tick(); };
  if (order === 'event-first') { await event(); await arrive(); } else { await arrive(); await event(); }
  expect(FakeSource.instances).toHaveLength(1);
  return b.data.plans.map((p) => p.status);
}

it('清单快照先到、事件后到，看板停在事件说的状态', async () => {
  expect(await planRace('response-first')).toEqual(['done']);
});

test.fails('先发出的清单快照晚到，不会盖掉更新的清单事件', async () => {
  expect(await planRace('event-first')).toEqual(['done']);
});

const idle = { state: 'idle', doing: null, turn_id: null, tasks_running: 0 };
const messages = { messages: [], notes: {}, pending: [], sys: [], status: 'idle' };

/** 说到一半 core 重启：那一轮的收尾永远不来。重连后 /api/messages 前 failures 次回 500。 */
async function restarted(failures: number) {
  let asked = 0; let down = false;
  const b = board((path) => {
    if (path.startsWith('/api/messages')) return down && asked++ < failures ? json({}, 500) : json(messages);
    if (path === '/api/agent/status') return json(idle);
    if (path.startsWith('/api/tasks')) return json({ tasks: [], plans: [], worker_event_cursor: 0 });
    return undefined;
  });
  source().onopen?.(); await tick();
  source().send('chat.delta', { turn_id: 't1', offset: 0, text: '说到一半' }, '1'); await tick();
  down = true; source().onerror?.(); await tick(6000);
  source().onopen?.();
  // 过十分钟，心跳照常。
  for (let i = 0; i < 40; i++) { await tick(15_000); source().send('heartbeat', {}, ''); }
  const view = turnView({ state: b.chat.state, conv: 'main', onMain: true, convView: null, agent: b.data.agent, outbox: [] });
  return { busy: view.working, status: b.data.agent?.state, asked, connections: FakeSource.instances.length };
}

it('重连后的消息快照读到了，没收尾的半截回复就清掉', async () => {
  expect(await restarted(0)).toEqual({ busy: false, status: 'idle', asked: 1, connections: 2 });
});

test.fails('没收尾的回复最终一定被清掉', async () => {
  expect((await restarted(1)).busy).toBe(false);
});
