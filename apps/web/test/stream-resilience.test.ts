import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('./intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { renderHook } from './intro-harness.ts';
import { BACKOFF_MAX_MS, HEARTBEAT_TIMEOUT_MS, RECONNECT_DELAY_MS, reconnectDelay, useStream, type StreamSinks } from '../src/use-stream.ts';

class FakeSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeSource[] = [];
  readyState = FakeSource.OPEN;
  onopen?: () => void;
  onerror?: () => void;
  listeners = new Map<string, (event: MessageEvent<string>) => void>();
  readonly url: string;
  constructor(url: string) { this.url = url; FakeSource.instances.push(this); }
  addEventListener(type: string, handler: (event: MessageEvent<string>) => void) { this.listeners.set(type, handler); }
  close() { this.readyState = FakeSource.CLOSED; }
  send(type: string, data: unknown = {}, lastEventId = '') {
    this.listeners.get(type)?.({ data: JSON.stringify(data), lastEventId } as MessageEvent<string>);
  }
}

const currentSource = () => {
  const s = FakeSource.instances.at(-1);
  if (!s) throw new Error('缺少 EventSource');
  return s;
};

let dispose: (() => void) | undefined;
let setConnected: ReturnType<typeof vi.fn<StreamSinks['setConnected']>>;
let setAgent: ReturnType<typeof vi.fn<StreamSinks['setAgent']>>;
let postMessage: ReturnType<typeof vi.fn>;
let winListeners: Map<string, Set<() => void>>;

function mount(read: (path: string, init?: RequestInit) => Promise<Response>) {
  const idle = vi.fn(async () => {});
  setConnected = vi.fn<StreamSinks['setConnected']>();
  setAgent = vi.fn<StreamSinks['setAgent']>();
  const sinks: StreamSinks = {
    dispatch: vi.fn(), known: { current: null }, setConnected, setTasks: vi.fn(), setPlans: vi.fn(), setWorkerEvents: vi.fn(), setEventsIncomplete: vi.fn(),
    setAgent, setChannels: vi.fn(), setSchedules: vi.fn(), setSuggestions: vi.fn(), setPulse: vi.fn(), setTurns: vi.fn(), setSettingsRev: vi.fn(), setIntroRev: vi.fn(),
    shown: { current: { tasks: [], plans: [], forgets: 0 } }, boot: null, onMilestone: vi.fn(), onOpened: vi.fn(),
    refresh: vi.fn(async () => null), catchUp: vi.fn(async () => null), refreshMeta: idle, refreshTasks: vi.fn(async () => 1), refreshInbox: idle, refreshThreads: idle, refreshForgets: idle,
    refreshBrain: vi.fn(), refreshWorkers: vi.fn(), refreshConversations: idle, refreshBots: vi.fn(), conv: { current: 'main' },
  };
  dispose = renderHook(() => useStream(read, sinks)).unmount;
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSource.instances = [];
  postMessage = vi.fn();
  winListeners = new Map();
  vi.stubGlobal('EventSource', FakeSource);
  vi.stubGlobal('webkit', { messageHandlers: { core: { postMessage } } });
  vi.stubGlobal('window', {
    addEventListener: (type: string, fn: () => void) => {
      const set = winListeners.get(type) ?? new Set<() => void>();
      set.add(fn);
      winListeners.set(type, set);
    },
    removeEventListener: (type: string, fn: () => void) => { winListeners.get(type)?.delete(fn); },
  });
});
afterEach(() => { dispose?.(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('指数退避随失败次数增长并受上限约束', () => {
  expect(reconnectDelay(0, () => 0)).toBe(250);
  expect(reconnectDelay(0, () => 1)).toBe(500);
  expect(reconnectDelay(2, () => 1)).toBe(2000);
  expect(reconnectDelay(10, () => 1)).toBe(BACKOFF_MAX_MS);
});

it('心跳续命看门狗；长时间收不到心跳判定半开假死，通知壳并重建流', async () => {
  mount(vi.fn(async () => new Response(JSON.stringify({ state: 'idle', doing: null, turn_id: null, tasks_running: 0 }), { status: 200 })));
  const first = currentSource();
  first.onopen?.();
  expect(postMessage).toHaveBeenCalledWith('up');
  // 每 20 秒来一次 heartbeat，超过一个超时窗口仍保持不断开。
  await vi.advanceTimersByTimeAsync(20_000);
  first.send('heartbeat');
  await vi.advanceTimersByTimeAsync(20_000);
  expect(currentSource()).toBe(first);
  // 之后完全静默，超时触发拆流、上报 down 并重连。
  await vi.advanceTimersByTimeAsync(HEARTBEAT_TIMEOUT_MS);
  expect(first.readyState).toBe(FakeSource.CLOSED);
  expect(setConnected).toHaveBeenLastCalledWith(false);
  expect(postMessage).toHaveBeenCalledWith('down');
  await vi.advanceTimersByTimeAsync(1000);
  expect(currentSource()).not.toBe(first);
});

it('WKWebView 卡在 CONNECTING 时 onerror 仍主动拆流重连', async () => {
  mount(vi.fn(async () => new Response('{}', { status: 200 })));
  const first = currentSource();
  first.readyState = FakeSource.CONNECTING;
  first.onerror?.();
  expect(first.readyState).toBe(FakeSource.CLOSED);
  expect(postMessage).toHaveBeenCalledWith('down');
  await vi.advanceTimersByTimeAsync(1000);
  expect(currentSource()).not.toBe(first);
});

it('重连后 /api/agent/status 首次失败会纳入对账重试直到拿到状态', async () => {
  let statusCalls = 0;
  const read = vi.fn(async (path: string) => {
    if (path === '/api/agent/status') {
      statusCalls++;
      if (statusCalls === 1) return new Response('{}', { status: 503 });
      return new Response(JSON.stringify({ state: 'idle', doing: null, turn_id: null, tasks_running: 0 }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  });
  mount(read);
  currentSource().onopen?.();
  await vi.advanceTimersByTimeAsync(0);
  expect(setAgent).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(RECONNECT_DELAY_MS);
  expect(statusCalls).toBe(2);
  expect(setAgent).toHaveBeenCalledWith({ state: 'idle', doing: null, turn_id: null, tasks_running: 0 });
});

it('yuan:wake 在断线时立刻清零退避重连，在半开时探测失败立刻拆流', async () => {
  let failStatus = false;
  const read = vi.fn(async (path: string) => {
    if (path === '/api/agent/status' && failStatus) throw new TypeError('Failed to fetch');
    return new Response(JSON.stringify({ state: 'idle', doing: null, turn_id: null, tasks_running: 0 }), { status: 200 });
  });
  mount(read);
  const first = currentSource();
  first.onopen?.();
  await vi.advanceTimersByTimeAsync(0);
  // 假死：看似连着但 status 探活失败 → yuan:wake 触发立刻拆流。
  failStatus = true;
  for (const fn of winListeners.get('yuan:wake') ?? []) fn();
  await vi.advanceTimersByTimeAsync(0);
  expect(first.readyState).toBe(FakeSource.CLOSED);
  expect(setConnected).toHaveBeenLastCalledWith(false);
  // 还没到退避时间，再来一次 yuan:wake 立刻发起新连接。
  failStatus = false;
  const before = FakeSource.instances.length;
  for (const fn of winListeners.get('yuan:wake') ?? []) fn();
  expect(FakeSource.instances.length).toBe(before + 1);
});
