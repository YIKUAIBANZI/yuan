import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentStep } from '@yuan/shared';
import { ChatLog } from '../src/chat-log.tsx';
import { chatReducer, initialState, placeStream, replyPieces } from '../src/chat-state.ts';
import type { Action, ChatMessage, ChatState } from '../src/chat-state.ts';

const run = (actions: Action[], from: ChatState = initialState) => actions.reduce(chatReducer, from);
const none = vi.fn();
const noop = () => {};

const user = (id: string, text: string, seq: number): ChatMessage => ({ event_id: id, actor: 'banz', text, device_seq: seq });
const yuan = (id: string, text: string, seq: number, extra: Partial<ChatMessage> = {}): ChatMessage => ({ event_id: id, actor: 'yuan', text, device_seq: seq, turn_id: 't1', ...extra });
const step: AgentStep = { id: 's1', turn_id: 't1', seq: 1, tool: 'shell', verb: '跑', title: 'ls', status: 'done', detail: '', started_at: '', ended_at: '' };

const snapshot = (messages: ChatMessage[]): Action => ({ type: 'snapshot', snapshot: { messages, notes: {}, pending: [], status: 'idle' } });
const withSteps = (messages: ChatMessage[]) => run([snapshot(messages), { type: 'step', step }]);
const delta = (offset: number, text: string, before?: string): Action => ({ type: 'delta', delta: { turn_id: 't1', offset, text, ...(before && { before }) } });

type Bubble = { who: 'steps' | 'banz' | 'yuan'; text: string; id?: string; partOf?: string; reaction?: string };
// ChatLog 的参数表另有会话在改（验收那几项）：这里多给的它不认也无妨，所以不按类型逐项对。
const props = (state: ChatState) => ({ state, dispatch: noop, name: '元', read: none, tasks: [], threads: [],
  grouped: { loose: [], running: [], pending: [], ended: [], itemsOf: () => [] }, eventsOf: () => [], fresh: () => false,
  viewingId: null, previewId: null, known: { current: null }, arrived: { current: new Set() }, brainLabel: () => null,
  reactions: {}, onReact: noop, onJump: noop, onConv: noop, taskConvs: [], plans: [], onPlan: noop, workerLabel: (id: string) => id, accepts: {}, reportedState: (r: { state: string }) => r.state, onAccept: noop, onDoubt: noop, changes: [], onUndo: noop, receipts: {},
  onRetry: noop, onReply: noop, onFile: noop, onTask: noop, onSteer: noop, failed: false, typing: false }) as unknown as Parameters<typeof ChatLog>[0];
const render = (state: ChatState) => renderToStaticMarkup(createElement(ChatLog, props(state)));
// 从上到下：步骤行和每个气泡里的字，加上它挂的那几个标记。
function view(state: ChatState): Bubble[] {
  const html = render(state);
  const tokens = html.match(/<article\b[^>]*>[\s\S]*?<\/article>|<div class="steps"/g) ?? [];
  return tokens.map((token): Bubble => {
    if (token.startsWith('<div')) return { who: 'steps', text: '' };
    const head = token.match(/^<article\b[^>]*>/)?.[0] ?? '';
    const reaction = token.match(/class="msg-reaction"[^>]*>([^<]*)</)?.[1];
    const body = token.replace(/<time[^>]*>.*?<\/time>/g, '').replace(/<span class="visually-hidden">.*?<\/span>/g, '').replace(/<span class="msg-reaction".*?<\/span>/g, '');
    const text = body.replace(/<\/p>|<\/div>/g, '\n').replace(/<[^>]*>/g, '').replace(/\n+/g, ' ').trim();
    return {
      who: head.includes('msg-banz') ? 'banz' : 'yuan', text,
      ...(head.match(/data-message-id="([^"]*)"/) && { id: head.match(/data-message-id="([^"]*)"/)?.[1] }),
      ...(head.match(/data-part-of="([^"]*)"/) && { partOf: head.match(/data-part-of="([^"]*)"/)?.[1] }),
      ...(reaction && { reaction }),
    };
  });
}
const order = (state: ChatState) => view(state).map(b => b.who === 'steps' ? '〔步骤〕' : b.text);

describe('回复被插话切开：落盘', () => {
  it('回答到一半插了一句：行、A、好、B；步骤只出一次在 A 前，评分和时间只在 B 上', () => {
    const state = withSteps([user('u1', '行', 1), user('u2', '好', 2),
      yuan('y1', 'A\n\nB', 3, { occurred_at: '2026-12-04T10:00:00Z', splits: [{ at: 3, before: 'u2' }] })]);
    expect(order(state)).toEqual(['行', '〔步骤〕', 'A', '好', 'B']);
    const bubbles = view(state);
    expect(bubbles.filter(b => b.who === 'steps')).toHaveLength(1);
    expect(bubbles.find(b => b.text === 'B')?.id).toBe('y1');
    expect(bubbles.find(b => b.text === 'A')).toMatchObject({ partOf: 'y1' });
    expect(bubbles.find(b => b.text === 'A')?.id).toBeUndefined();
    const html = render(state);
    expect(html.match(/aria-label="回应"/g)).toHaveLength(1);
    expect(html.match(/class="msg-when"/g)).toHaveLength(1);
  });

  it('连插两句：行、A、好、好、B', () => {
    const state = withSteps([user('u1', '行', 1), user('u2', '好', 2), user('u3', '好', 3),
      yuan('y1', 'A\n\nB', 4, { splits: [{ at: 3, before: 'u2' }] })]);
    expect(order(state)).toEqual(['行', '〔步骤〕', 'A', '好', '好', 'B']);
    const two = withSteps([user('u1', '行', 1), user('u2', '好', 2), user('u3', '嗯', 3),
      yuan('y1', 'A\n\nB\n\nC', 4, { splits: [{ at: 3, before: 'u2' }, { at: 6, before: 'u3' }] })]);
    expect(order(two)).toEqual(['行', '〔步骤〕', 'A', '好', 'B', '嗯', 'C']);
  });

  it('回答后才插话、元只回了表情：行、A、好（挂着表情），回复原位不出空气泡', () => {
    const state = withSteps([user('u1', '行', 1), user('u2', '好', 2),
      yuan('y1', 'A', 3, { splits: [{ at: 1, before: 'u2' }] }),
      { event_id: 'r1', actor: 'yuan', text: '👍', device_seq: 4, turn_id: 't2', reaction_to: 'u2' }]);
    const bubbles = view(state);
    expect(bubbles.filter(b => b.who !== 'steps').map(b => b.text.replace('👍', '').trim())).toEqual(['行', 'A', '好']);
    expect(bubbles.find(b => b.text.startsWith('A'))?.id).toBe('y1');
    expect(bubbles.find(b => b.text.startsWith('好'))?.reaction).toBe('👍');
    expect(bubbles.filter(b => b.who === 'yuan')).toHaveLength(1);
  });

  it('切点那句不在已加载的消息里：不拆，一个气泡，字完整', () => {
    const state = run([snapshot([user('u1', '行', 1), yuan('y1', 'A\n\nB', 3, { splits: [{ at: 3, before: 'gone' }] })])]);
    expect(order(state)).toEqual(['行', 'A B']);
    expect(view(state).find(b => b.who === 'yuan')).toMatchObject({ id: 'y1' });
  });

  it('不带 splits 的回复：一个气泡', () => {
    const state = run([snapshot([user('u1', '行', 1), yuan('y1', 'A\n\nB', 2)])]);
    expect(order(state)).toEqual(['行', 'A B']);
  });
});

describe('回复被插话切开：流式', () => {
  const base = run([snapshot([user('u1', '行', 1)]), { type: 'step', step }, delta(0, 'A')]);

  it('「好」已进 messages：在正在出的 A 下面；再来 B 之后是 行、A、好、B，B 开头没空行', () => {
    const beforeB = run([snapshot([user('u1', '行', 1), user('u2', '好', 2)])], base);
    expect(order(beforeB)).toEqual(['行', '〔步骤〕', 'A', '好']);
    const state = run([delta(1, '\n\nB', 'u2')], beforeB);
    expect(order(state)).toEqual(['行', '〔步骤〕', 'A', '好', 'B']);
    const b = view(state).at(-1);
    expect(b?.text).toBe('B');
    expect(render(state)).not.toMatch(/<div class="msg-text"><p>\s*<\/p>/);
  });

  it('「好」还在 outbox：A 仍在它上面；带 before 的片到了以后顺序不变', () => {
    const sending = run([{ type: 'sendStart', localId: 'l1', text: '好' }], base);
    expect(order(sending)).toEqual(['行', '〔步骤〕', 'A', '好']);
    const recorded = run([{ type: 'sendOk', localId: 'l1', eventId: 'u2' }, delta(1, '\n\nB', 'u2')], sending);
    expect(order(recorded)).toEqual(['行', '〔步骤〕', 'A', '好', 'B']);
  });

  it('整个过程里 A 不换位置', () => {
    const states = [
      base,
      run([{ type: 'sendStart', localId: 'l1', text: '好' }], base),
      run([{ type: 'sendOk', localId: 'l1', eventId: 'u2' }], run([{ type: 'sendStart', localId: 'l1', text: '好' }], base)),
      run([snapshot([user('u1', '行', 1), user('u2', '好', 2)])], base),
      run([snapshot([user('u1', '行', 1), user('u2', '好', 2)]), delta(1, '\n\nB', 'u2')], base),
    ];
    const positionOfA = states.map(s => order(s).indexOf('A'));
    expect(positionOfA).toEqual([2, 2, 2, 2, 2]);
  });

  it('offset 为 0 的 delta 重来：之前的段清掉', () => {
    const cut = run([snapshot([user('u1', '行', 1), user('u2', '好', 2)]), delta(1, '\n\nB', 'u2')], base);
    expect(order(cut)).toEqual(['行', '〔步骤〕', 'A', '好', 'B']);
    const again = run([delta(0, 'C')], cut);
    expect(order(again)).toEqual(['行', '好', '〔步骤〕', 'C']);
    expect(again.stream?.parts).toHaveLength(1);
  });

  it('同一个切点重放：不会多切一段', () => {
    const once = run([snapshot([user('u1', '行', 1), user('u2', '好', 2)]), delta(1, '\n\nB', 'u2')], base);
    const twice = run([delta(1, '\n\nB', 'u2')], once);
    expect(twice.stream?.parts).toHaveLength(2);
    expect(order(twice)).toEqual(order(once));
  });
});

describe('placeStream / replyPieces', () => {
  it('placeStream：before 指的那句在眼前就摆在它上面，最后一段在末尾', () => {
    const messages = [user('u1', '行', 1), user('u2', '好', 2)];
    const state = run([delta(0, 'A'), delta(1, '\n\nB', 'u2')], { ...initialState, messages });
    expect(placeStream(state.stream as NonNullable<ChatState['stream']>, messages, [], {})).toEqual(['m:u2', null]);
  });

  it('replyPieces：按切点切开，最后一段留在原位；before 不在眼前的并进下一段；切点在末尾给空的最后一段', () => {
    expect(replyPieces('A\n\nB', [{ at: 3, before: 'u2' }], () => true)).toEqual([{ text: 'A', before: 'u2' }, { text: 'B', before: null }]);
    expect(replyPieces('A\n\nB', [{ at: 3, before: 'u2' }], () => false)).toEqual([{ text: 'A\n\nB', before: null }]);
    expect(replyPieces('A', [{ at: 1, before: 'u2' }], () => true)).toEqual([{ text: 'A', before: 'u2' }, { text: '', before: null }]);
  });
});
