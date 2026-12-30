import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ArchiveEvent, ConversationView, MessagesResponse } from '@yuan/shared';

// 元开了旁聊：话下面一行；这句实时到、主人正看着这条时切过去，翻历史、刷新、重连补发的不切。
vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('./intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { renderHook } from './intro-harness.ts';
import { ChatLog } from '../src/chat-log.tsx';
import { chatReducer, initialState, type ChatMessage, type ChatState } from '../src/chat-state.ts';
import { REPLAY_QUIET_MS, RECONNECT_DELAY_MS, useStream, type StreamSinks } from '../src/use-stream.ts';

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

const opened = { conv: 'cv-s1', title: '周报格式' };
const reply = (id: string, over: Partial<ArchiveEvent & { opened: typeof opened }> = {}) =>
  ({ type: 'assistant_message', actor: 'yuan', event_id: id, text: '另开了一条', turn_id: `t-${id}`, inbound_ids: [], device_seq: 1, ...over }) as unknown as ArchiveEvent;
const snapshot = (messages: ArchiveEvent[]): MessagesResponse => ({ messages, notes: {}, pending: [], status: 'idle' });

describe('刚到时切过去', () => {
  let onOpened: ReturnType<typeof vi.fn<(conv: string) => void>>;
  let conv: { current: string };
  let latest: MessagesResponse;
  let dispose: (() => void) | undefined;
  beforeEach(() => {
    vi.useFakeTimers(); FakeSource.instances = [];
    vi.stubGlobal('EventSource', FakeSource);
    onOpened = vi.fn<(conv: string) => void>(); conv = { current: 'main' }; latest = snapshot([]);
    const idle = vi.fn(async () => {});
    const sinks: StreamSinks = {
      dispatch: vi.fn(), known: { current: null }, setConnected: vi.fn(), setTasks: vi.fn(), setPlans: vi.fn(), setWorkerEvents: vi.fn(), setEventsIncomplete: vi.fn(),
      setAgent: vi.fn(), setChannels: vi.fn(), setSchedules: vi.fn(), setSuggestions: vi.fn(), setPulse: vi.fn(), setTurns: vi.fn(), setSettingsRev: vi.fn(), setIntroRev: vi.fn(),
      shown: { current: { tasks: [], plans: [], forgets: 0 } }, boot: null, onMilestone: vi.fn(), onOpened,
      refresh: vi.fn(async () => latest), catchUp: vi.fn(async () => latest), refreshMeta: idle, refreshTasks: vi.fn(async () => 1), refreshInbox: idle, refreshThreads: idle, refreshForgets: idle,
      refreshBrain: vi.fn(), refreshWorkers: vi.fn(), refreshConversations: idle, refreshBots: vi.fn(), conv,
    };
    dispose = renderHook(() => useStream(vi.fn(async () => new Response('{}', { status: 404 })), sinks)).unmount;
  });
  afterEach(() => { dispose?.(); vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('正看着的这条收尾，那句带着开的旁聊：切过去一次', async () => {
    source().onopen?.();
    latest = snapshot([reply('y1', { opened } as never)]);
    source().send('chat.done', { turn_id: 't-y1', event_id: 'y1', text: '另开了一条', ok: true }, 'boot:1');
    await vi.advanceTimersByTimeAsync(0);
    expect(onOpened).toHaveBeenCalledExactlyOnceWith('cv-s1');
  });

  it('bot 的对话里也一样；没开旁聊的那句不切', async () => {
    conv.current = 'cv-bot';
    source().onopen?.();
    latest = snapshot([reply('y1')]);
    source().send('chat.done', { turn_id: 't-y1', event_id: 'y1', text: '好', ok: true, conv: 'cv-bot' }, 'boot:1');
    await vi.advanceTimersByTimeAsync(0);
    expect(onOpened).not.toHaveBeenCalled();
    latest = snapshot([reply('y2', { opened } as never)]);
    source().send('chat.done', { turn_id: 't-y2', event_id: 'y2', text: '另开了一条', ok: true, conv: 'cv-bot' }, 'boot:2');
    await vi.advanceTimersByTimeAsync(0);
    expect(onOpened).toHaveBeenCalledExactlyOnceWith('cv-s1');
  });

  it('主人在看别的对话：不切', async () => {
    conv.current = 'cv-other';
    source().onopen?.();
    latest = snapshot([reply('y1', { opened } as never)]);
    source().send('chat.done', { turn_id: 't-y1', event_id: 'y1', text: '另开了一条', ok: true }, 'boot:1');
    await vi.advanceTimersByTimeAsync(0);
    expect(onOpened).not.toHaveBeenCalled();
  });

  it('刷新、连上时读到的旧话不切；断线重连补发的收尾不切，补发窗口过了再来的照切', async () => {
    latest = snapshot([reply('y0', { opened } as never)]);
    source().onopen?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(onOpened).not.toHaveBeenCalled();
    source().send('conversations.changed', {}, 'boot:1');
    const first = source(); first.readyState = FakeSource.CLOSED; first.onerror?.();
    await vi.advanceTimersByTimeAsync(RECONNECT_DELAY_MS);
    expect(source().url).toContain('last_event_id=boot%3A1');
    source().onopen?.();
    latest = snapshot([reply('y1', { opened } as never)]);
    source().send('chat.done', { turn_id: 't-y1', event_id: 'y1', text: '另开了一条', ok: true }, 'boot:2');
    await vi.advanceTimersByTimeAsync(0);
    expect(onOpened).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(REPLAY_QUIET_MS);
    latest = snapshot([reply('y2', { opened: { conv: 'cv-s2', title: '' } } as never)]);
    source().send('chat.done', { turn_id: 't-y2', event_id: 'y2', text: '另开了一条', ok: true }, 'boot:3');
    await vi.advanceTimersByTimeAsync(0);
    expect(onOpened).toHaveBeenCalledExactlyOnceWith('cv-s2');
  });
});

describe('话下面那一行', () => {
  const said = (over: Partial<ChatMessage> = {}): ChatMessage =>
    ({ event_id: 'y1', actor: 'yuan', text: '另开了一条', device_seq: 1, occurred_at: '2026-12-05T10:00:00.000Z', turn_id: 't1', opened, ...over });
  const side = (title: string) => ({ id: 'cv-s1', kind: 'side', title, parent: 'main', pinned: false, position: 0, status: 'idle', doing: null, last: null }) as ConversationView;
  const snap = (messages: ChatMessage[]) => chatReducer(initialState, { type: 'snapshot', snapshot: { messages, notes: {}, pending: [], status: 'idle' } });
  const noop = () => {};
  const render = (state: ChatState, convOf: (id: string) => ConversationView | null) => {
    const html = renderToStaticMarkup(createElement(ChatLog, ({ state, dispatch: noop, name: '元', read: noop, tasks: [], threads: [],
      grouped: { loose: [], running: [], pending: [], ended: [], itemsOf: () => [] }, eventsOf: () => [], fresh: () => false,
      viewingId: null, previewId: null, known: { current: null }, arrived: { current: new Set() }, brainLabel: () => null,
      reactions: {}, onReact: noop, onJump: noop, taskConvs: [], plans: [], onPlan: noop, workerLabel: (id: string) => id, accepts: {}, reportedState: (r: { state: string }) => r.state, onAccept: noop, onDoubt: noop, changes: [], onUndo: noop, receipts: {},
      onRetry: noop, onReply: noop, onFile: noop, onTask: noop, onSteer: noop, onConv: noop, convOf, bots: { proposals: [], approve: noop, reject: noop }, skillCards: [], onSkill: noop, failed: false, typing: false }) as unknown as Parameters<typeof ChatLog>[0]));
    const at = html.indexOf('<div class="msg-tickets msg-made" data-made="side"');
    return at === -1 ? '' : html.slice(at);
  };

  it('快照、翻页里带着开的旁聊，ChatMessage 也带着', () => {
    const state = snap([said()]);
    expect(state.messages[0]?.opened).toEqual(opened);
    const older = chatReducer(state, { type: 'page', dir: 'older', edge: state.messages[0]?.device_seq as number, snapshot: { messages: [said({ event_id: 'y0', device_seq: 0, opened: { conv: 'cv-s0', title: 'a' } })], notes: {}, pending: [], status: 'idle' } });
    expect(older.messages.map(m => m.opened?.conv)).toEqual(['cv-s0', 'cv-s1']);
  });

  it('旁聊还在：按钮，名字照左栏现在的（改过名就是新名）', () => {
    const html = render(snap([said()]), id => id === 'cv-s1' ? side('改过的名字') : null);
    expect(html).toContain('<button type="button" class="msg-ticket" data-to="cv-s1" aria-label="去旁聊「改过的名字」"');
  });

  it('收起了：只是一行字，名字用话里带的；没起名叫新旁聊', () => {
    const gone = render(snap([said()]), () => null);
    expect(gone).toContain('周报格式');
    expect(gone).not.toContain('<button');
    expect(render(snap([said({ opened: { conv: 'cv-s1', title: '' } })]), () => null)).toContain('新旁聊');
  });

  it('没开旁聊的话下面没有这一行', () => {
    expect(render(snap([said({ opened: undefined })]), () => side('x'))).toBe('');
  });
});
