import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { SuggestionView } from '@yuan/shared';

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
const sg = (id: string): SuggestionView => ({ id, title: `事${id}`, why: `因为${id}`, ask: `做${id}` });

let setSuggestions: ReturnType<typeof vi.fn<StreamSinks['setSuggestions']>>;
let read: ReturnType<typeof vi.fn<(path: string) => Promise<Response>>>;
let dispose: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers(); FakeSource.instances = [];
  vi.stubGlobal('EventSource', FakeSource);
  setSuggestions = vi.fn<StreamSinks['setSuggestions']>();
  const idle = vi.fn(async () => {});
  read = vi.fn(async (path: string) => path === '/api/suggestions'
    ? new Response(JSON.stringify({ suggestions: [sg('a'), sg('b')] }), { status: 200 })
    : new Response('{}', { status: 404 }));
  const sinks: StreamSinks = {
    dispatch: vi.fn(), known: { current: null }, setConnected: vi.fn(), setTasks: vi.fn(), setPlans: vi.fn(), setWorkerEvents: vi.fn(), setEventsIncomplete: vi.fn(),
    setAgent: vi.fn(), setChannels: vi.fn(), setSchedules: vi.fn(), setSuggestions, setPulse: vi.fn(), setTurns: vi.fn(), setSettingsRev: vi.fn(), setIntroRev: vi.fn(),
    shown: { current: { tasks: [], plans: [], forgets: 0 } }, boot: null, onMilestone: vi.fn(), onOpened: vi.fn(),
    refresh: vi.fn(async () => null), catchUp: vi.fn(async () => null), refreshMeta: idle, refreshTasks: vi.fn(async () => 1), refreshInbox: idle, refreshThreads: idle, refreshForgets: idle, refreshBrain: vi.fn(), refreshWorkers: vi.fn(), refreshConversations: idle, refreshBots: vi.fn(), conv: { current: 'main' },
  };
  dispose = renderHook(() => useStream(read as never, sinks)).unmount;
});
afterEach(() => { dispose?.(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('连上时取一次 /api/suggestions，结果交给 setSuggestions', async () => {
  source().onopen?.();
  await vi.advanceTimersByTimeAsync(0);
  expect(read.mock.calls.map(c => c[0])).toContain('/api/suggestions');
  expect(setSuggestions).toHaveBeenCalledExactlyOnceWith([sg('a'), sg('b')]);
});

it('suggestions.updated 用 data.suggestions 整组替换，空的也换', () => {
  source().onopen?.();
  source().send('suggestions.updated', { suggestions: [sg('c')] }, 'boot:1');
  expect(setSuggestions).toHaveBeenLastCalledWith([sg('c')]);
  source().send('suggestions.updated', { suggestions: [] }, 'boot:2');
  expect(setSuggestions).toHaveBeenLastCalledWith([]);
});
