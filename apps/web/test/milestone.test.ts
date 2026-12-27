import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PlanView, TaskView } from '@yuan/shared';

// 里程碑只在实时看到一单做完时放：快照、第一次见到、重连补发的都不算。
vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('./intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { renderHook } from './intro-harness.ts';
import { RECONNECT_DELAY_MS, REPLAY_QUIET_MS, useStream, type StreamSinks } from '../src/use-stream.ts';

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

const task = (id: string, over: Partial<TaskView> = {}): TaskView => ({ id, report_mode: 'phase', rev: 1, assignment_ids: [], title: id, worker: 'fake', branch: null, baseline: null,
  status: 'running', ticket_status: 'running', outcome: null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [],
  wording: { recorded: '', delivered: null, confirmed: null }, events: [], ...over });
const done = (id: string) => task(id, { rev: 2, status: 'completed', ticket_status: 'ended', outcome: 'done' });
const plan = (status: PlanView['status']): PlanView => ({ id: 'p', turn_id: 't', title: 'p', status, stop_reason: null, rev: 1, steps: [], revisions: [] });

let shown: { tasks: TaskView[]; plans: PlanView[]; forgets: number };
let onMilestone: ReturnType<typeof vi.fn<() => void>>;
let dispose: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers(); FakeSource.instances = [];
  vi.stubGlobal('EventSource', FakeSource);
  shown = { tasks: [], plans: [], forgets: 0 }; onMilestone = vi.fn<() => void>();
  const idle = vi.fn(async () => {});
  const sinks: StreamSinks = {
    dispatch: vi.fn(), known: { current: null }, setConnected: vi.fn(), setTasks: vi.fn(), setPlans: vi.fn(), setWorkerEvents: vi.fn(), setEventsIncomplete: vi.fn(),
    setAgent: vi.fn(), setChannels: vi.fn(), setSchedules: vi.fn(), setSuggestions: vi.fn(), setPulse: vi.fn(), setTurns: vi.fn(), setSettingsRev: vi.fn(), setIntroRev: vi.fn(),
    shown: { current: shown }, boot: null, onMilestone, onOpened: vi.fn(),
    refresh: vi.fn(async () => null), catchUp: vi.fn(async () => null), refreshMeta: idle, refreshTasks: vi.fn(async () => 1), refreshInbox: idle, refreshThreads: idle, refreshForgets: idle, refreshBrain: vi.fn(), refreshWorkers: vi.fn(), refreshConversations: idle, refreshBots: vi.fn(), conv: { current: 'main' },
  };
  dispose = renderHook(() => useStream(vi.fn(async () => new Response('{}', { status: 404 })), sinks)).unmount;
});
afterEach(() => { dispose?.(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('眼前在跑的一单实时做完：放一次里程碑；清单走完也放', () => {
  source().onopen?.();
  shown.tasks = [task('a')];
  source().send('task.updated', done('a'), 'boot:1');
  expect(onMilestone).toHaveBeenCalledTimes(1);
  shown.plans = [plan('active')];
  source().send('plan.updated', plan('done'), 'boot:2');
  expect(onMilestone).toHaveBeenCalledTimes(2);
});

it('第一次见到就已做完（快照之前的、新开页看到的）、没做成的：不放', () => {
  source().onopen?.();
  source().send('task.updated', done('new'), 'boot:1');
  shown.tasks = [task('a')];
  source().send('task.updated', task('a', { rev: 2, status: 'failed', ticket_status: 'ended', outcome: 'failed' }), 'boot:2');
  shown.plans = [plan('active')];
  source().send('plan.updated', plan('stopped'), 'boot:3');
  expect(onMilestone).not.toHaveBeenCalled();
});

it('断线重连后补发的做完不放；补发窗口过了再做完的照放', async () => {
  source().onopen?.();
  source().send('agent.status', { state: 'idle', doing: null, turn_id: null, tasks_running: 1 }, 'boot:1');
  const first = source(); first.readyState = FakeSource.CLOSED; first.onerror?.();
  await vi.advanceTimersByTimeAsync(RECONNECT_DELAY_MS);
  expect(source()).not.toBe(first); expect(source().url).toContain('last_event_id=boot%3A1');
  source().onopen?.();
  shown.tasks = [task('a'), task('b')];
  source().send('task.updated', done('a'), 'boot:2');
  expect(onMilestone).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(REPLAY_QUIET_MS);
  source().send('task.updated', done('b'), 'boot:3');
  expect(onMilestone).toHaveBeenCalledTimes(1);
});
