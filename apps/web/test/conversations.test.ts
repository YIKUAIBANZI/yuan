import { describe, expect, it } from 'vitest';
import type { BotView, ConversationView, ScheduleView } from '@yuan/shared';
import { layout, placeChanges, visibleOrder } from '../src/conversations.ts';
import { botOf } from '../src/schedules-pane.tsx';
import { stackTop } from '../src/workspace.tsx';
import { mainLastSaid } from '../src/board/view.ts';
import { initialState } from '../src/chat-state.ts';

const conv = (o: Partial<ConversationView> & Pick<ConversationView, 'id' | 'kind'>): ConversationView =>
  ({ title: '', parent: null, pinned: false, position: 0, status: 'idle', doing: null, last: null, ...o });

const bot = conv({ id: 'b1', kind: 'bot', title: '周报', bot: { id: 'bot1', name: '周报' }, pinned: true, position: 1 });
const pinned = conv({ id: 'a1', kind: 'agent', pinned: true, position: 0 });
const loose = conv({ id: 'a2', kind: 'agent', position: 0 });
const side = conv({ id: 's1', kind: 'side', parent: 'b1', bot: { id: 'bot1', name: '周报' } });
const list = [loose, side, bot, pinned];

describe('左栏里的 bot', () => {
  it('bot 在上区，和固定的直连对话按先后排；它的旁聊挂在它下面', () => {
    const { top, bottom, sides } = layout(list);
    expect(top.map(c => c.id)).toEqual(['a1', 'b1']);
    expect(bottom.map(c => c.id)).toEqual(['a2']);
    expect(sides.get('b1')?.map(c => c.id)).toEqual(['s1']);
    expect(visibleOrder(list, () => false)).toEqual(['main', 'a1', 'b1', 's1', 'a2']);
    expect(visibleOrder(list, id => id === 'b1')).toEqual(['main', 'a1', 'b1', 'a2']);
  });

  it('bot 能在上区里挪到最前，不带 pinned', () => {
    expect(placeChanges(list, 'b1', true, 0)).toEqual([['b1', { position: 0 }], ['a1', { position: 1 }]]);
  });

  it('bot 放不到下区', () => {
    expect(placeChanges(list, 'b1', false, 0)).toEqual([]);
  });

  it('直连对话照旧能在两区之间挪', () => {
    expect(placeChanges(list, 'a2', true, 2)).toEqual([['a2', { position: 2, pinned: true }]]);
    expect(placeChanges(list, 'a1', false, 0)).toEqual([['a1', { pinned: false }], ['a2', { position: 1 }]]);
  });
});

describe('右栏资料跟着对话走', () => {
  const lists = { tasks: [], inbox: [], schedules: [], pulse: null, forgets: [], channels: [], plans: [], panel: 'profile' as const, bots: [] };
  const stack = [{ kind: 'memory' as const }, { kind: 'bot-skills' as const, id: 'bot1' }];

  it('在 bot 那边：元的几页不算，落到它自己的页', () => {
    expect(stackTop([{ kind: 'bot-role', id: 'bot1' }], { ...lists, bot: 'bot1' }).detail).toEqual({ kind: 'bot-role', id: 'bot1' });
    expect(stackTop([{ kind: 'memory' }], { ...lists, bot: 'bot1' }).detail).toBeNull();
  });

  it('换到别的 bot 或回到元，前一个 bot 的页不算', () => {
    expect(stackTop(stack, { ...lists, bot: 'bot2' }).detail).toBeNull();
    expect(stackTop(stack, { ...lists, bot: null }).detail).toEqual({ kind: 'memory' });
  });
});

describe('bot 的定时', () => {
  const sched = (id: string, conv: string | null) => ({ id, conv }) as ScheduleView;
  const bots = [{ id: 'bot1', name: '周报', conv: 'b1' }] as BotView[];
  const lists = { tasks: [], inbox: [], pulse: null, forgets: [], channels: [], plans: [], panel: 'profile' as const, bots };

  it('按对话认出是哪个 bot 的；元的、bot 不在了的认不出', () => {
    expect(botOf(sched('s1', 'b1'), bots)?.id).toBe('bot1');
    expect(botOf(sched('s2', null), bots)).toBeNull();
    expect(botOf(sched('s3', 'gone'), bots)).toBeNull();
  });

  it('从 bot 的定时页点进详情，返回落回定时页；换到元那边详情还在，定时页不算', () => {
    const stack = [{ kind: 'bot-schedules' as const, id: 'bot1' }, { kind: 'schedule' as const, id: 's1' }];
    const schedules = [sched('s1', 'b1')];
    expect(stackTop(stack, { ...lists, schedules, bot: 'bot1' })).toEqual({ depth: 1, detail: { kind: 'schedule', id: 's1' } });
    expect(stackTop(stack.slice(0, 1), { ...lists, schedules, bot: 'bot1' }).detail).toEqual({ kind: 'bot-schedules', id: 'bot1' });
    expect(stackTop(stack.slice(0, 1), { ...lists, schedules, bot: null }).detail).toBeNull();
  });

  it('从任务面板的总览进：不看眼前是谁，一层层退；bot 归档了退回列表', () => {
    const stack = [{ kind: 'bot-schedules' as const, id: 'bot1' }, { kind: 'bot-pulse' as const, id: 'bot1' }];
    const tasks = { ...lists, panel: 'tasks' as const, schedules: [], bot: null };
    expect(stackTop(stack, tasks)).toEqual({ depth: 1, detail: { kind: 'bot-pulse', id: 'bot1' } });
    expect(stackTop(stack.slice(0, 1), tasks)).toEqual({ depth: 0, detail: { kind: 'bot-schedules', id: 'bot1' } });
    expect(stackTop(stack, { ...tasks, bots: [] })).toEqual({ depth: -1, detail: null });
  });
});

it('左栏元那行：汇报和气泡同一句、不露 [[…]]；主人回某句的只露自己说的', () => {
  const last = (actor: 'yuan' | 'banz', text: string) => mainLastSaid({ ...initialState, messages: [{ event_id: 'm', actor, text }] }, true, null, ['下载页'])?.text;
  expect(last('yuan', '1 个任务：下载页 工人在问你问题，等你回答；问的是：要改吗？\n[[改]] [[保持原样]]')).toBe('下载页 工人在问：要改吗？');
  expect(last('banz', '\n> 「下载页」：按时间排了。\n\n改成按名称')).toBe('改成按名称');
});
