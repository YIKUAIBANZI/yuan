import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { RoutineProposal, RoutineState, ScheduleView } from '@yuan/shared';
const h = vi.hoisted(() => ({ values: [] as unknown[], cursor: 0 }));
vi.mock('react', async original => ({ ...await original<typeof import('react')>(),
  useCallback: (f: unknown) => f,
  useState: (initial: unknown) => { const i = h.cursor++; if (!(i in h.values)) h.values[i] = initial; return [h.values[i], (v: unknown) => { h.values[i] = typeof v === 'function' ? (v as (p: unknown) => unknown)(h.values[i]) : v; }]; },
}));
import { useBots } from '../src/bots.ts';
import { ChatLog } from '../src/chat-log.tsx';
import { chatReducer, initialState } from '../src/chat-state.ts';
import type { ChatMessage } from '../src/chat-state.ts';
import { RoutineCard } from '../src/routine-card.tsx';
import { cronText } from '../src/schedule-text.ts';

beforeEach(() => { h.values = []; h.cursor = 0; });

const daily: RoutineProposal = { id: 'r1', name: '每日对账', cron: '0 21 * * *', prompt: '把今天的账对一遍，交一份差额清单。\n写在回话里，一笔一行。' };
const said = (id: string, seq: number, routine: RoutineProposal): ChatMessage =>
  ({ event_id: id, actor: 'yuan', text: `第 ${seq} 句`, device_seq: seq, occurred_at: '2026-12-24T10:00:00.000Z', turn_id: `t${seq}`, routine_proposal: routine });
const snap = (messages: ChatMessage[]) => chatReducer(initialState, { type: 'snapshot', snapshot: { messages, notes: {}, pending: [], status: 'idle' } });
const noop = () => {};
const sched = (over: Partial<ScheduleView> = {}) => ({ id: 's1', name: '每日对账', cron: '0 21 * * *', ...over }) as ScheduleView;
const render = (routines: RoutineState[], schedules: ScheduleView[] = [], messages = [said('y1', 1, daily)]) => { h.cursor = 0; return renderToStaticMarkup(createElement(ChatLog, ({ state: snap(messages), dispatch: noop, name: '元', read: noop, tasks: [], threads: [],
  grouped: { loose: [], running: [], pending: [], ended: [], itemsOf: () => [] }, eventsOf: () => [], fresh: () => false,
  viewingId: null, previewId: null, known: { current: null }, arrived: { current: new Set() }, brainLabel: () => null,
  reactions: {}, onReact: noop, onJump: noop, taskConvs: [], plans: [], onPlan: noop, workerLabel: (id: string) => id, changes: [], onUndo: noop, receipts: {},
  onRetry: noop, onReply: noop, onFile: noop, onTask: noop, onSteer: noop, onConv: noop, bots: { proposals: [], routines, approve: noop, reject: noop, addRoutine: noop, tryRoutine: noop, rejectRoutine: noop },
  schedules, onSchedule: noop, skillCards: [], onSkill: noop, failed: false, typing: false }) as unknown as Parameters<typeof ChatLog>[0])); };
/** 只看卡那一块：上面那句话自己带评分钮。 */
const cards = (html: string) => html.match(/<article[^>]*data-routine=.*?<\/article>/gs) ?? [];
const card = (routines: RoutineState[], schedules?: ScheduleView[]) => { const all = cards(render(routines, schedules)); expect(all).toHaveLength(1); return all[0] as string; };
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>(.*?)<\/button>/gs)].map(m => m[1]);

describe('专岗那句话下面的定时卡', () => {
  it('快照里带着提议的那条，ChatMessage 也带着', () => {
    expect(snap([said('y1', 1, daily)]).messages[0]?.routine_proposal).toEqual(daily);
  });

  it('没定（routines 里查不到也算）：名字、时间、整段原话、三个钮', () => {
    for (const states of [[], [{ id: 'r1', state: 'open' as const }]]) {
      const html = card(states);
      expect(html).toContain('data-state="open"');
      expect(html).toContain('每日对账');
      expect(html).toContain('每天 21:00');
      expect(html).toContain(daily.prompt);
      expect(buttons(html)).toEqual(['忽略', '试运行', '添加']);
    }
  });

  it('先跑过：少了「试运行」', () => {
    expect(buttons(card([{ id: 'r1', state: 'open', tried: true }]))).toEqual(['忽略', '添加']);
  });

  it('认不出的 cron 原样用等宽字', () => {
    const html = render([], [], [said('y1', 1, { ...daily, cron: '*/5 * * * *' })]);
    expect(cards(html)[0]).toContain('class="routine-when mono">*/5 * * * *<');
  });

  it('加了：收成一行、能点开那条日程，名字和时间照日程现在的', () => {
    const html = card([{ id: 'r1', state: 'added', schedule_id: 's1' }], [sched({ name: '晚间对账', cron: '0 22 * * *' })]);
    expect(html).toContain('data-state="added"');
    expect(html).toContain('data-to="s1"');
    expect(html).toContain('晚间对账');
    expect(html).toContain('每天 22:00');
    expect(html).not.toContain(daily.prompt);
  });

  it('加了以后日程删掉了：只是一行字，不能点', () => {
    const html = card([{ id: 'r1', state: 'added', schedule_id: 's1' }], []);
    expect(html).toContain('每日对账');
    expect(html).not.toContain('<button');
  });

  it('不用：一行「没加」；换掉的什么都不画', () => {
    const html = card([{ id: 'r1', state: 'declined' }]);
    expect(html).toContain('已取消添加「每日对账」');
    expect(html).not.toContain('<button');
    expect(cards(render([{ id: 'r1', state: 'replaced' }]))).toEqual([]);
  });

  it('同一条提议跟在两句话下面：只画后面那句下面的', () => {
    const html = render([{ id: 'r1', state: 'open', tried: true }], [], [said('y1', 1, daily), said('y2', 2, daily)]);
    expect(cards(html)).toHaveLength(1);
    expect(html.indexOf('data-routine="r1"')).toBeGreaterThan(html.indexOf('第 2 句'));
  });
});

describe('cron 的人话', () => {
  it('星期是几天逗号分开的', () => {
    expect(cronText('0 9 * * 1,3,5')).toEqual({ text: '每周一、三、五 9:00', raw: false });
  });
});

type E = ReactElement<{ children?: unknown; onClick?: () => void; disabled?: boolean; role?: string }>;
const nodes = (x: unknown): E[] => Array.isArray(x) ? x.flatMap(nodes) : x && typeof x === 'object' && 'props' in x ? [x as E, ...nodes((x as E).props.children)] : [];
const button = (tree: unknown, name: string) => nodes(tree).find(e => e.type === 'button' && e.props.children === name) as E;
const flush = () => new Promise(r => setTimeout(r, 0));

describe('点卡上的钮', () => {
  it('请求在路上三个钮都不能再点；core 拒了卡里写那句话，钮恢复', async () => {
    let fail!: (e: Error) => void;
    const bots = { routines: [], addRoutine: () => new Promise<void>((_, reject) => { fail = reject; }), tryRoutine: async () => {}, rejectRoutine: async () => {} };
    const draw = () => { h.cursor = 0; return RoutineCard({ proposal: daily, bots, schedules: [], onSchedule: noop }); };
    const off = () => ['忽略', '试运行', '添加'].map(n => button(draw(), n).props.disabled);
    button(draw(), '添加').props.onClick?.();
    expect(off()).toEqual([true, true, true]);
    fail(new Error('已经有叫「每日对账」的日程了'));
    await flush();
    expect(nodes(draw()).find(e => e.props.role === 'alert')?.props.children).toBe('已经有叫「每日对账」的日程了');
    expect(off()).toEqual([false, false, false]);
  });
});

describe('useBots 里的定时提议', () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const hook = (read: (path: string, init?: RequestInit) => Promise<Response>) => { h.cursor = 0; return useBots(read as never); };

  it('旧 core 不给 routines：当空', async () => {
    const read = vi.fn(async () => json({ bots: [] }));
    hook(read).refresh();
    await flush();
    expect(hook(read).routines).toEqual([]);
  });

  it('试运行、添加、不用：各打各的接口，卡当场就变', async () => {
    const read = vi.fn(async (path: string) => path === '/api/bots' ? json({ bots: [], routines: [{ id: 'r1', state: 'open' }, { id: 'r2', state: 'open' }] })
      : path.endsWith('/add') ? json({ schedule_id: 's1' }) : new Response(null, { status: path.endsWith('/try') ? 202 : 204 }));
    hook(read).refresh();
    await flush();
    await hook(read).tryRoutine('r1');
    expect(hook(read).routines[0]).toEqual({ id: 'r1', state: 'open', tried: true });
    await hook(read).addRoutine('r1');
    await hook(read).rejectRoutine('r2');
    expect(hook(read).routines).toEqual([{ id: 'r1', state: 'added', tried: true, schedule_id: 's1' }, { id: 'r2', state: 'declined' }]);
    for (const path of ['r1/try', 'r1/add', 'r2/reject']) expect(read).toHaveBeenCalledWith(`/api/bots/routines/${path}`, { method: 'POST', body: '{}' });
  });

  it('被拒：抛 core 那句话，卡不动', async () => {
    const read = vi.fn(async (path: string) => path === '/api/bots' ? json({ bots: [], routines: [{ id: 'r1', state: 'open' }] }) : json({ error: '「记账」已经归档了' }, 409));
    hook(read).refresh();
    await flush();
    await expect(hook(read).addRoutine('r1')).rejects.toThrow('「记账」已经归档了');
    expect(hook(read).routines).toEqual([{ id: 'r1', state: 'open' }]);
  });
});
