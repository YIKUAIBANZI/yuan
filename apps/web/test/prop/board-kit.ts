// 整块看板加一个假 core：对话列表、任务、发消息都可控，写请求记下来。用之前要 vi.mock('react') 成 fakeHooks。
import { vi } from 'vitest';
import type { ConversationView, TaskView } from '@yuan/shared';
import { mountBoard, source, stubBoard } from '../board-harness.ts';
import { fakeStorage } from './fake-storage.ts';

export type Call = { path: string; method: string; body: string };
export const side = (id: string, extra: Partial<ConversationView> = {}): ConversationView =>
  ({ id, kind: 'side', title: '', parent: 'main', pinned: false, position: 0, status: 'idle', doing: null, last: null, ...extra });

export type Core = {
  convs: ConversationView[]; tasks: TaskView[]; plans: unknown[]; calls: Call[];
  /** 某个写请求要卡住时返回一个还没兑现的回应；返回 undefined 走默认。 */
  hold?: (call: Call) => Promise<Response> | undefined;
};

export const tick = async (board?: { draw: () => void }) => { for (let n = 0; n < 6; n++) { await new Promise(r => setTimeout(r, 0)); board?.draw(); } };
export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
export const deferred = <T>() => { let resolve!: (value: T) => void; let reject!: (why: unknown) => void; const promise = new Promise<T>((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

export function world(over: Partial<Core> = {}, extra: Record<string, unknown> = {}) {
  const core: Core = { convs: [], tasks: [], plans: [], calls: [], ...over };
  vi.stubGlobal('localStorage', fakeStorage());
  // 宽屏；看板只问宽窄。
  extra = { setTimeout: (f: () => void, ms?: number) => setTimeout(f, ms), clearTimeout: (id: number) => clearTimeout(id), matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), ...extra };
  vi.stubGlobal('requestAnimationFrame', (f: () => void) => { queueMicrotask(f); return 0; });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit = {}) => {
    const call = { path, method: init.method ?? 'GET', body: String(init.body ?? '') };
    if (call.method !== 'GET') core.calls.push(call);
    const held = core.hold?.(call);
    if (held) return held;
    if (path === '/api/conversations') return json({ conversations: core.convs, agents: [] });
    if (path.startsWith('/api/tasks') && call.method === 'GET') return json({ tasks: core.tasks, plans: core.plans, more: false, worker_event_cursor: 0 });
    if (path.startsWith('/api/messages') && call.method === 'GET') return json({ messages: [], notes: {}, pending: [], status: 'idle' });
    if (path === '/api/messages') return json({ event_id: `e${core.calls.length}`, status: 'recorded' }, 202);
    return json({}, 404);
  }));
  const open = async () => {
    const page = stubBoard(extra);
    const board = mountBoard();
    source().onopen?.();
    await tick(board);
    return { ...board, dispatch: page.dispatch };
  };
  return { core, open };
}
