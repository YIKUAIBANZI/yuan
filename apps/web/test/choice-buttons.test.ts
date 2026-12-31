// 元末行的 [[选项]]：不进气泡，只在最新那句元的话下面画成一排钮，点一下就是主人说了那句。
import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChatLog } from '../src/chat-log.tsx';
import { chatReducer, initialState } from '../src/chat-state.ts';
import type { Action, ChatMessage, ChatState } from '../src/chat-state.ts';

const run = (actions: Action[], from: ChatState = initialState) => actions.reduce(chatReducer, from);
const noop = () => {};
const user = (id: string, text: string, seq: number, extra: Partial<ChatMessage> = {}): ChatMessage => ({ event_id: id, actor: 'banz', text, device_seq: seq, ...extra });
const yuan = (id: string, text: string, seq: number, extra: Partial<ChatMessage> = {}): ChatMessage => ({ event_id: id, actor: 'yuan', text, device_seq: seq, turn_id: 't1', ...extra });
const snapshot = (messages: ChatMessage[]): Action => ({ type: 'snapshot', snapshot: { messages, notes: {}, pending: [], status: 'idle' } });
const stateOf = (messages: ChatMessage[]) => run([snapshot(messages)]);

const ASK = '要订吗？\n[[订]] [[先放着]]';
const onChoice = vi.fn();
const props = (state: ChatState) => ({ state, dispatch: noop, name: '元', read: noop, tasks: [], threads: [],
  grouped: { loose: [], running: [], pending: [], ended: [], itemsOf: () => [] }, eventsOf: () => [], fresh: () => false,
  viewingId: null, previewId: null, known: { current: null }, arrived: { current: new Set() }, brainLabel: () => null,
  reactions: {}, onReact: noop, onJump: noop, onConv: noop, taskConvs: [], plans: [], onPlan: noop, workerLabel: (id: string) => id, accepts: {}, reportedState: (r: { state: string }) => r.state, onAccept: noop, onDoubt: noop, changes: [], onUndo: noop, receipts: {},
  onRetry: noop, onReply: noop, onFile: noop, onTask: noop, onSteer: noop, skillCards: [], onSkill: noop, onChoice, failed: false, typing: false }) as unknown as Parameters<typeof ChatLog>[0];
const html = (state: ChatState) => renderToStaticMarkup(createElement(ChatLog, props(state)));
const buttons = (state: ChatState) => [...html(state).matchAll(/<button[^>]*class="pill msg-choice"[^>]*>([^<]*)<\/button>/g)].map(m => m[1]);

type Props = Record<string, unknown> & { children?: ReactNode };
const nodes = (n: ReactNode, out: ReactElement<Props>[] = []): ReactElement<Props>[] => {
  if (Array.isArray(n)) n.forEach(c => nodes(c, out));
  else if (n && typeof n === 'object' && 'props' in n) { out.push(n as ReactElement<Props>); nodes((n as ReactElement<Props>).props.children, out); }
  return out;
};

describe('选项钮', () => {
  it('选项行不在气泡里，钮挂在最新那句元的话下面', () => {
    const state = stateOf([user('u1', '帮我看看', 1), yuan('y1', ASK, 2)]);
    const out = html(state);
    expect(out).not.toContain('[[');
    expect(out).toContain('要订吗？');
    expect(buttons(state)).toEqual(['订', '先放着']);
  });

  it('只给了一个答案也画成钮', () => {
    const state = stateOf([yuan('y1', '导完回我一句。\n[[导好了，让 Codex 接着跑]]', 1)]);
    expect(html(state)).not.toContain('[[');
    expect(buttons(state)).toEqual(['导好了，让 Codex 接着跑']);
  });

  it('只有最新一句元的话有钮，更早的元的话没有', () => {
    const state = stateOf([yuan('y0', '旧问题？\n[[甲]] [[乙]]', 1), user('u1', '甲', 2), yuan('y1', ASK, 3)]);
    expect(buttons(state)).toEqual(['订', '先放着']);
    expect(html(state)).not.toContain('[[');
  });

  it('主人说了话、有待发的、正在流、翻在旧段：都不出钮', () => {
    const base = stateOf([yuan('y1', ASK, 1)]);
    expect(buttons(base)).toHaveLength(2);
    expect(buttons(stateOf([yuan('y1', ASK, 1), user('u1', '先放着', 2)]))).toEqual([]);
    expect(buttons(run([{ type: 'sendStart', localId: 'l1', text: '嗯' }], base))).toEqual([]);
    expect(buttons(run([{ type: 'delta', delta: { turn_id: 't2', offset: 0, text: '在想' } }], base))).toEqual([]);
    expect(buttons({ ...base, live: false })).toEqual([]);
  });

  it('元在主人那句上点了表情排在最后：钮还在', () => {
    const state = stateOf([yuan('y1', ASK, 1), user('u1', '好', 2), yuan('y2', ASK, 3), { event_id: 'r1', actor: 'yuan', text: '👍', device_seq: 4, turn_id: 't3', reaction_to: 'u1' }]);
    expect(buttons(state)).toEqual(['订', '先放着']);
  });

  it('回复被插话切开：钮在最后一段下面', () => {
    const state = stateOf([user('u1', '帮我订', 1), user('u2', '要便宜的', 2),
      yuan('y1', '先看航班\n\n要订吗？\n[[订]] [[先放着]]', 3, { splits: [{ at: 4, before: 'u2' }] })]);
    const out = html(state);
    expect(buttons(state)).toEqual(['订', '先放着']);
    expect(out.indexOf('msg-choices')).toBeGreaterThan(out.indexOf('要订吗？'));
    expect(out.indexOf('先看航班')).toBeLessThan(out.indexOf('要便宜的'));
    expect(out.match(/msg-choices/g)).toHaveLength(1);
  });

  it('点钮：onChoice 收到正好那个选项的字', () => {
    const tree = nodes(ChatLog(props(stateOf([yuan('y1', ASK, 1)]))) as ReactNode);
    const group = tree.find(e => e.props.className === 'msg-choices');
    const picks = nodes(group?.props.children ?? null).filter(e => e.type === 'button');
    expect(picks.map(b => b.props.children)).toEqual(['订', '先放着']);
    (picks[1]?.props.onClick as () => void)();
    expect(onChoice).toHaveBeenCalledExactlyOnceWith('先放着');
  });

  it('流到一半的 [[…不画出来', () => {
    const state = run([{ type: 'delta', delta: { turn_id: 't9', offset: 0, text: '要订吗？\n[[订' } }], stateOf([user('u1', '嗯', 1)]));
    const out = html(state);
    expect(out).toContain('要订吗？');
    expect(out).not.toContain('[[');
  });
});

// 工人先做了再说一声的那几句：改法一直挂在它自己下面，点了算回这一句。
describe('先做了再说一声的选项钮', () => {
  const task = (ticket_status: 'running' | 'ended') => ({ id: 'a', title: '下载页', ticket_status });
  const choice = (id: string, seq: number) => yuan(id, `「下载页」：列表按时间排了。\n[[改成按名称]]`, seq, { report_about: [{ id: 'a', kind: 'choice' }] });
  const withTask = (state: ChatState, ticket_status: 'running' | 'ended' = 'running') => ({ ...props(state), tasks: [task(ticket_status)] }) as unknown as Parameters<typeof ChatLog>[0];
  const later = [user('u1', '周六天气怎么样', 2), yuan('y2', '多云。\n[[记一下]]', 3)];
  const out = (state: ChatState, status?: 'ended') => renderToStaticMarkup(createElement(ChatLog, withTask(state, status)));
  const labels = (html: string) => [...html.matchAll(/class="pill msg-choice"[^>]*>([^<]*)</g)].map(m => m[1]);

  it('不是最后一条也在，和最新那句自己的钮各挂各的', () => {
    const html = out(stateOf([choice('c1', 1), ...later]));
    expect(labels(html)).toEqual(['改成按名称', '记一下']);
    expect(html).not.toContain('[[');
  });

  it('点了带着那一句交出去；最新那句的普通选项不带', () => {
    onChoice.mockClear();
    const messages = [choice('c1', 1), ...later];
    const buttons = nodes(ChatLog(withTask(stateOf(messages))) as ReactNode).filter(e => e.type === 'button' && String(e.props.className).includes('msg-choice'));
    for (const b of buttons) (b.props.onClick as () => void)();
    expect(onChoice.mock.calls).toEqual([['改成按名称', expect.objectContaining({ event_id: 'c1' })], ['记一下']]);
  });

  it('任务名挂在上面、不带状态，气泡里不再说一遍', () => {
    const html = out(stateOf([choice('c1', 1)]));
    expect(html).toMatch(/<button[^>]*class="msg-ticket"[^>]*><span class="msg-ticket-title">下载页<\/span><\/button>/);
    expect(html.match(/下载页/g)).toHaveLength(2);
    expect(html).toContain('data-lead="「下载页」："');
  });

  it('回过（正在发的也算）或票结束了：钮收起，气泡那句还在', () => {
    const answered = stateOf([choice('c1', 1), user('u1', '改成按名称', 2, { reply_to: 'c1' })]);
    const sending = run([{ type: 'sendStart', localId: 'l1', text: '改成按名称', replyTo: 'c1' }], stateOf([choice('c1', 1)]));
    for (const html of [out(answered), out(sending)]) {
      expect(labels(html)).toEqual([]);
      expect(html).toContain('id="message-c1"');
      expect(html).toContain('列表按时间排了');
    }
    expect(labels(out(stateOf([choice('c1', 1), ...later]), 'ended'))).toEqual(['记一下']);
  });
});

describe('做完的汇报挂的图', () => {
  const report = (cover?: { id: string; name: string; size: number }) => stateOf([yuan('y1', '首页改好了。', 1, { report_tickets: [{ id: 'a', title: '首页', state: 'awaiting', ...(cover && { cover }) }] })]);

  it('带 cover 的气泡下面画这张图；没有 cover 就没有；下面没有验收和质疑', () => {
    const withCover = html(report({ id: 'f1', name: '首页.png', size: 1 }));
    expect(withCover).toMatch(/<div class="msg-cover">.*aria-label="首页\.png".*src="\/api\/files\/f1\/raw"/s);
    expect(withCover.indexOf('msg-cover')).toBeGreaterThan(withCover.indexOf('首页改好了'));
    expect(html(report())).not.toContain('msg-cover');
    for (const out of [withCover, html(report())]) expect(out).not.toMatch(/>(验收|质疑)</);
  });
});
