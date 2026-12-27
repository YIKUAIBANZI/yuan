import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PulseView } from '@yuan/shared';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('./intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { renderHook } from './intro-harness.ts';
import { useStream, type StreamSinks } from '../src/use-stream.ts';

class FakeSource {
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
  send(type: string, data: unknown, lastEventId: string) { this.listeners.get(type)?.({ data: JSON.stringify(data), lastEventId } as MessageEvent<string>); }
}
const source = () => { const current = FakeSource.instances.at(-1); if (!current) throw new Error('缺少 EventSource'); return current; };
const view = (today: number, enabled = true): PulseView => ({ enabled, today, max: 3, last_at: null, runs: [] });

let setPulse: ReturnType<typeof vi.fn<StreamSinks['setPulse']>>;
let pulseStatus: number;
let dispose: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers(); FakeSource.instances = []; pulseStatus = 200;
  vi.stubGlobal('EventSource', FakeSource);
  setPulse = vi.fn<StreamSinks['setPulse']>();
  const idle = vi.fn(async () => {});
  const read = vi.fn(async (path: string) => path === '/api/pulse' && pulseStatus === 200
    ? new Response(JSON.stringify(view(1)), { status: 200 })
    : new Response('{}', { status: pulseStatus === 200 ? 404 : pulseStatus }));
  const sinks: StreamSinks = {
    dispatch: vi.fn(), known: { current: null }, setConnected: vi.fn(), setTasks: vi.fn(), setPlans: vi.fn(), setWorkerEvents: vi.fn(), setEventsIncomplete: vi.fn(),
    setAgent: vi.fn(), setChannels: vi.fn(), setSchedules: vi.fn(), setSuggestions: vi.fn(), setPulse, setTurns: vi.fn(), setSettingsRev: vi.fn(), setIntroRev: vi.fn(),
    shown: { current: { tasks: [], plans: [], forgets: 0 } }, boot: null, onMilestone: vi.fn(), onOpened: vi.fn(),
    refresh: vi.fn(async () => null), catchUp: vi.fn(async () => null), refreshMeta: idle, refreshTasks: vi.fn(async () => 1), refreshInbox: idle, refreshThreads: idle, refreshForgets: idle, refreshBrain: vi.fn(), refreshWorkers: vi.fn(), refreshConversations: idle, refreshBots: vi.fn(), conv: { current: 'main' },
  };
  dispose = renderHook(() => useStream(read as never, sinks)).unmount;
});
afterEach(() => { dispose?.(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('连上时取一次 /api/pulse，交给 setPulse', async () => {
  source().onopen?.();
  await vi.advanceTimersByTimeAsync(0);
  expect(setPulse).toHaveBeenCalledExactlyOnceWith(view(1));
});

it('pulse.updated 整个替换', () => {
  source().onopen?.();
  source().send('pulse.updated', view(2, false), 'boot:1');
  expect(setPulse).toHaveBeenLastCalledWith(view(2, false));
  source().send('pulse.updated', view(3), 'boot:2');
  expect(setPulse).toHaveBeenLastCalledWith(view(3));
});

it('/api/pulse 读失败：不调 setPulse，已有的值不被清掉', async () => {
  pulseStatus = 500;
  source().onopen?.();
  await vi.advanceTimersByTimeAsync(0);
  expect(setPulse).not.toHaveBeenCalled();
});
