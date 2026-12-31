import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentStep } from '@yuan/shared';
vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('./intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { MAC } from '../src/machine.ts';
import { FakeSource, mountBoard, source, stubBoard } from './board-harness.ts';
import { click, text } from './intro-harness.ts';
import { ChatLog } from '../src/chat-log.tsx';
import { chatReducer, initialState } from '../src/chat-state.ts';
import type { Action, ChatMessage } from '../src/chat-state.ts';
import { matches } from '../src/sidebar.tsx';
import { SECTIONS } from '../src/settings/sheet.tsx';
import { readShown, writeShown } from '../src/ui-state.ts';

const BRAIN = '显示回复来源模型';
const STEPS = '显示对话中的工具调用';
const step = (status: AgentStep['status']): AgentStep => ({ id: `s-${status}`, turn_id: 't1', seq: 1, tool: 'shell', verb: '运行', title: 'ls', status, detail: '', started_at: '', ended_at: null });
const messages: ChatMessage[] = [
  { event_id: 'u1', actor: 'banz', text: '看一下', device_seq: 1 },
  { event_id: 'y1', actor: 'yuan', text: '看完了', device_seq: 2, turn_id: 't1', brain: 'antigravity' },
];
const memory = () => {
  const map = new Map<string, string>();
  return { map, getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { map.set(k, v); }, removeItem: (k: string) => { map.delete(k); } };
};
afterEach(() => { vi.unstubAllGlobals(); FakeSource.instances = []; });

it('两样各存各的：没存过是显示，关了读回来是关，存储坏了当显示', () => {
  const storage = memory();
  expect([readShown('brain', storage), readShown('steps', storage)]).toEqual([true, true]);
  writeShown('brain', false, storage);
  expect([readShown('brain', storage), readShown('steps', storage)]).toEqual([false, true]);
  writeShown('brain', true, storage);
  expect(readShown('brain', storage)).toBe(true);
  expect(readShown('steps', { getItem: () => { throw new Error('blocked'); } })).toBe(true);
});

it('左栏搜索搜得到这两条，落在「通用」', () => {
  const items = SECTIONS.find(s => s.id === 'general')?.items;
  vi.stubGlobal('window', {});
  const found = (query: string) => items?.({ channels: [], machine: MAC }).filter(i => matches(i.label, query)).map(i => i.label);
  expect(found('来源模型')).toEqual([BRAIN]);
  expect(found('工具调用')).toEqual([STEPS]);
});

describe('整块看板', () => {
  let storage: ReturnType<typeof memory>;
  beforeEach(() => {
    storage = memory();
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const brain = { brains: [{ id: 'antigravity', label: 'Google Antigravity' }], order: [], chain: ['antigravity'], switches: [], permits: [], found: [] };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => url === '/api/brain' ? json(brain)
      : url.startsWith('/api/messages') ? json({ messages, notes: {}, pending: [], status: 'idle', steps: { t1: [step('done')] } }) : json({}, 404)));
  });
  /** 挂看板，等那句回话读回来。再调一次就是刷新：localStorage 还是那一份。 */
  async function open() {
    stubBoard();
    vi.stubGlobal('localStorage', storage);
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const board = mountBoard({ expand: [ChatLog] });
    source().onopen?.();
    await vi.waitFor(() => expect(board.chatLog().state.messages).toHaveLength(2));
    await vi.waitFor(() => expect(board.chatLog().brainLabel('antigravity')).toBe('Google Antigravity'));
    const has = (name: string) => board.all().filter(e => e.props.className === name);
    const sw = (id: string) => board.all().find(e => e.props.id === id);
    return { ...board, sw,
      seen: () => ({ brain: has('msg-brain').map(e => text(e)), steps: has('steps').length }),
      settings: async () => { board.sidebar().onSettings({ section: 'general' }); await vi.waitFor(() => expect(sw('show-brain')).toBeDefined()); },
    };
  }

  it('默认两样都在，开关都是开', async () => {
    const board = await open();
    expect(board.seen()).toEqual({ brain: ['Google Antigravity'], steps: 1 });
    await board.settings();
    expect([board.sw('show-brain'), board.sw('show-steps')].map(e => e?.props['aria-checked'])).toEqual([true, true]);
    board.unmount();
  });

  it('关一个只收那一样，当场生效并写进 localStorage；刷新后还关着，再打开就回来', async () => {
    const board = await open();
    await board.settings();
    click(board.sw('show-brain'));
    await vi.waitFor(() => expect(board.seen()).toEqual({ brain: [], steps: 1 }));
    expect(storage.map.get('yuan.show-brain')).toBe('false');
    click(board.sw('show-steps'));
    await vi.waitFor(() => expect(board.seen()).toEqual({ brain: [], steps: 0 }));
    expect(storage.map.get('yuan.show-steps')).toBe('false');
    // 只是不画：消息和步骤都还在手上。
    expect(board.chatLog().state.steps.t1).toHaveLength(1);
    expect(board.chatLog().state.messages[1]?.brain).toBe('antigravity');
    board.unmount();

    const again = await open();
    expect(again.seen()).toEqual({ brain: [], steps: 0 });
    await again.settings();
    expect(again.sw('show-steps')?.props['aria-checked']).toBe(false);
    click(again.sw('show-steps'));
    await vi.waitFor(() => expect(again.seen()).toEqual({ brain: [], steps: 1 }));
    expect(storage.map.has('yuan.show-steps')).toBe(false);
    again.unmount();
  });
});

describe('工具调用关着时，还没做完的', () => {
  const noop = () => {};
  const render = (actions: Action[], over: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(ChatLog, {
    state: actions.reduce(chatReducer, initialState), dispatch: noop, name: '元', read: noop, tasks: [], threads: [],
    grouped: { loose: [], running: [], pending: [], ended: [], itemsOf: () => [] }, eventsOf: () => [], fresh: () => false,
    viewingId: null, previewId: null, known: { current: null }, arrived: { current: new Set() }, brainLabel: () => null,
    reactions: {}, onReact: noop, onJump: noop, onConv: noop, taskConvs: [], plans: [], onPlan: noop, workerLabel: (id: string) => id, changes: [], onUndo: noop, receipts: {},
    onRetry: noop, onReply: noop, onFile: noop, onTask: noop, onSteer: noop, failed: false, typing: false, ...over } as unknown as Parameters<typeof ChatLog>[0]));
  const asked = messages.slice(0, 1);
  const snapshot = (list: ChatMessage[], status: 'idle' | 'running'): Action => ({ type: 'snapshot', snapshot: { messages: list, notes: {}, pending: [], status } });

  it('在跑的整行收起，三个点还在', () => {
    const actions: Action[] = [snapshot(asked, 'running'), { type: 'step', step: step('running') }];
    expect(render(actions, { typing: true })).toContain('data-running');
    const hidden = render(actions, { typing: true, showSteps: false });
    expect(hidden).not.toContain('class="steps"');
    expect(hidden).toContain('msg-typing');
  });

  it('说了半句再去跑工具：步骤行收起，半句后面接三个点；跑完就没了', () => {
    const half: Action[] = [snapshot(asked, 'running'), { type: 'delta', delta: { turn_id: 't1', offset: 0, text: '我先看看' } }];
    const running: Action[] = [...half, { type: 'step', step: step('running') }];
    expect(render(running)).not.toContain('msg-typing');
    const hidden = render(running, { showSteps: false });
    expect(hidden).not.toContain('class="steps"');
    expect(hidden.indexOf('msg-typing')).toBeGreaterThan(hidden.indexOf('我先看看'));
    expect(render([...half, { type: 'step', step: step('done') }], { showSteps: false })).not.toContain('msg-typing');
  });

  it('失败的那步也收起，这一轮失败的卡照出', () => {
    const actions: Action[] = [snapshot(messages, 'idle'), { type: 'step', step: step('failed') }];
    expect(render(actions)).toContain('class="steps"');
    const hidden = render(actions, { failed: true, showSteps: false });
    expect(hidden).not.toContain('class="steps"');
    expect(hidden).toContain('chat-failure');
  });
});
