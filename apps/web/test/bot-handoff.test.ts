import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Handoff, TaskView } from '@yuan/shared';
import { ChatLog } from '../src/chat-log.tsx';
import { chatReducer, initialState } from '../src/chat-state.ts';
import type { ChatMessage, ChatState } from '../src/chat-state.ts';
import { conclusionOf } from '../src/conclusion.ts';
import { botState, groupOf, groupTasks, statusOf } from '../src/ui-state.ts';
import { stackTop } from '../src/workspace.tsx';

const bot = { id: 'bot1', name: '研究员', conv: 'cv-bot1' };
const ticket = (over: Partial<TaskView> = {}): TaskView => ({ id: 'tkt-1', rev: 1, report_mode: 'phase', assignment_ids: [], title: '竞品定价对比', worker: '', branch: null, baseline: null,
  status: 'running', ticket_status: 'running', outcome: null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], events: [],
  wording: { recorded: '任务已记下', delivered: null, confirmed: null }, bot, ...over });
const ended = (outcome: TaskView['outcome'], status: TaskView['status'] = 'completed') => ticket({ status, ticket_status: 'ended', outcome });

describe('交给 bot 的票的状态', () => {
  it.each([
    ['排队', ticket({ status: 'queued', ticket_status: 'open' }), 'queued', '排队', 'running'],
    ['进行中', ticket(), 'running', '进行中', 'running'],
    ['正在询问元', ticket({ ticket_status: 'waiting_user', waiting_on: 'question' }), 'asking', '正在询问元', 'running'],
    ['已完成', ended('done'), 'done', '已完成', 'ended'],
    ['未完成', ended('failed', 'failed'), 'failed', '未完成', 'ended'],
    ['取消', ended('cancelled', 'stopped'), 'cancelled', '取消', 'ended'],
  ] as const)('%s', (_name, t, state, word, group) => {
    expect(botState(t)).toBe(state);
    expect(statusOf(t, [])).toMatchObject({ group, text: word });
    expect(groupOf(t, [])).toBe(group);
  });

  it('做完不进「等你」，也不说等验收', () => {
    const g = groupTasks([ended('done')], []);
    expect(g.pending).toEqual([]); expect(g.ended).toHaveLength(1);
    expect(conclusionOf(ended('done'), [])).toEqual({ kind: 'done' });
  });

  it('bot 的票没有任务页：路由里留着的那一页不算在', () => {
    const lists = { tasks: [ticket()], inbox: [], schedules: [], pulse: null, forgets: [], channels: [], plans: [], panel: 'tasks' as const, bots: [], bot: null };
    expect(stackTop([{ kind: 'task', id: 'tkt-1' }], lists).detail).toBeNull();
  });
});

const base = { device_id: 'd', occurred_at: '2026-12-04T10:00:00.000Z' };
const handoff = (id: string, seq: number, h: Handoff): ChatMessage => ({ ...base, event_id: id, actor: 'worker', text: '', device_seq: seq, handoff: h });
const card: Handoff = { kind: 'ticket', ticket_id: 'tkt-1', title: '竞品定价对比', goal: '对比三家的定价', deliverable: '一张表', acceptance: ['三家都有', '标出处'], context: '主人在看要不要涨价' };
const noop = () => {};
const props = (state: ChatState, tasks: TaskView[]) => ({ state, dispatch: noop, name: '元', read: noop, tasks, threads: [],
  grouped: { loose: [], running: [], pending: [], ended: [], itemsOf: () => [] }, eventsOf: () => [], fresh: () => false,
  viewingId: null, previewId: null, known: { current: null }, arrived: { current: new Set() }, brainLabel: () => null,
  reactions: {}, onReact: noop, onJump: noop, taskConvs: [], plans: [], onPlan: noop, workerLabel: (id: string) => id, accepts: {}, reportedState: (r: { state: string }) => r.state, onAccept: noop, onDoubt: noop, changes: [], onUndo: noop, receipts: {},
  onRetry: noop, onReply: noop, onFile: noop, onTask: noop, onSteer: noop, onConv: noop, failed: false, typing: false }) as unknown as Parameters<typeof ChatLog>[0];
const render = (state: ChatState, tasks: TaskView[]) => renderToStaticMarkup(createElement(ChatLog, props(state, tasks)));
const snap = (messages: ChatMessage[], notes: ChatState['notes'] = {}) =>
  chatReducer(initialState, { type: 'snapshot', snapshot: { messages, notes, pending: [], status: 'idle' } });

describe('bot 那条对话里的「元交来」', () => {
  it('票：标题、做什么、交什么，验收和背景收着，带票现在的状态；能被跳到', () => {
    const html = render(snap([handoff('assign:tkt-1', 1, card)]), [ticket()]);
    expect(html).toContain('id="message-assign:tkt-1"');
    expect(html).toContain('data-handoff="ticket"');
    expect(html).toContain('元交来');
    expect(html).toContain('竞品定价对比');
    for (const label of ['做什么', '交什么', '验收', '背景']) expect(html).toContain(`>${label}<`);
    expect(html).not.toContain('<details open');
    expect(html).toContain('data-bot-state="running"');
    expect(html).toContain('>进行中<');
    // 不是谁说的话：没有评分、没有「你：」「元：」。
    expect(html).not.toContain('msg-bar');
    expect(html).not.toContain('visually-hidden');
  });

  it('没有背景就不画背景；回答是一张小卡', () => {
    const bare: Handoff = { ...card as Extract<Handoff, { kind: 'ticket' }>, context: undefined };
    expect(render(snap([handoff('assign:tkt-1', 1, bare)]), [ticket()])).not.toContain('背景');
    const html = render(snap([handoff('ans-1', 2, { kind: 'answer', ticket_id: 'tkt-1', text: '按人民币算' })]), [ticket()]);
    expect(html).toContain('data-handoff="answer"');
    expect(html).toContain('元答');
    expect(html).toContain('按人民币算');
  });
});

describe('元回话下面的派活回执', () => {
  it('交给 bot 的：头像、bot 名、哪件活和状态，没有「补一句」', () => {
    const said: ChatMessage = { ...base, event_id: 'e1', actor: 'yuan', text: '交给研究员了。', device_seq: 1, turn_id: 'turn-1' };
    const html = render(snap([said], { e1: [{ kind: 'dispatch_receipt', ticket_id: 'tkt-1', status_text: '已派', ticket_status: 'running' }] }), [ticket()]);
    expect(html).toContain('data-bot-conv="cv-bot1"');
    expect(html).toContain('data-task-id="tkt-1"');
    expect(html).toContain('研究员');
    expect(html).toContain('竞品定价对比 · 进行中');
    expect(html).not.toContain('补一句');
  });
});
