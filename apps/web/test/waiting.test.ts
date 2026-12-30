// 待处理清单是唯一来源：黄色角标、标题、右栏「待处理」说的必须是同一批事。
import { describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ChannelState, ChannelView, ConversationView, InboxItem, PanelItem, PlanView, TaskView, WorkerEvent } from '@yuan/shared';

// 置顶、移除在任务页里是从面板快照读的，得和算清单用的是同一份。
const panel = vi.hoisted(() => ({ items: [] as unknown[] }));
vi.mock('../src/task-panel.tsx', async original => ({ ...await original<typeof import('../src/task-panel.tsx')>(),
  useTaskPanel: () => ({ snapshot: { namespace: 'unpaired', timezone: 'Asia/Shanghai', rev: 1, items: panel.items, drops: [] }, mutate: async () => {} }) }));

const { TasksPane } = await import('../src/tasks-pane.tsx');
const { Signal, signalText } = await import('../src/signal.tsx');
const { groupTasks } = await import('../src/ui-state.ts');
const { freshTasks, needsYou, waitingOf } = await import('../src/waiting.ts');
const { fakeOps } = await import('./fake-ops.ts');

const task = (over: Partial<TaskView> = {}): TaskView => ({ id: 't', rev: 1, report_mode: 'phase', assignment_ids: ['a'], title: '导出 PDF', worker: 'fake', branch: null, baseline: null,
  status: 'completed', ticket_status: 'waiting_user', outcome: null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], events: [],
  wording: { recorded: '任务已记下', delivered: null, confirmed: null }, ...over });
const done = (over: Partial<TaskView> = {}) => task({ ticket_status: 'ended', outcome: 'done', ...over });
const card = (over: Partial<InboxItem> = {}): InboxItem => ({ id: 'i', kind: 'approval', ref_id: null, body: {}, status: 'open', created_at: '2026-12-20T00:00:00Z', ...over });
const of = (ticket: string) => ({ ticket_id: ticket, task_title: '导出 PDF', worker: null, worktree: null, branch: null });
const channel = (id: ChannelView['id'], state: ChannelState, label: string = id): ChannelView => ({ id, label, state, owner: null });
const conv = (id: string, status: ConversationView['status'] = 'idle'): ConversationView => ({ id, kind: 'side', title: '订机票', parent: 'main', pinned: false, position: 0, status, doing: null, last: null, task: true });

type Data = { tasks?: TaskView[]; inbox?: InboxItem[]; channels?: ChannelView[]; skills?: number; taskConvs?: ConversationView[]; items?: PanelItem[] };
function waiting({ tasks = [], inbox = [], channels = [], skills = 0, taskConvs = [], items = [] }: Data) {
  const grouped = groupTasks(tasks, inbox);
  return { grouped, taskConvs, ...waitingOf({ grouped, taskConvs, channels, skills }, items) };
}

function pane(data: Data) {
  const w = waiting(data);
  panel.items = data.items ?? [];
  return renderToStaticMarkup(createElement(TasksPane, { tab: 'today', grouped: w.grouped, waiting: { list: w.list, hidden: w.hidden }, plans: [], eventsOf: () => [], fresh: () => false, incomplete: false,
    taskConvs: w.taskConvs, suggestions: [], ops: fakeOps(), onTake: vi.fn(), onDrop: vi.fn(), onTask: vi.fn(), onPlan: vi.fn(), onItem: vi.fn(), onChannel: vi.fn(), onSkills: vi.fn(),
    onConv: vi.fn(), onConvDone: vi.fn(), onAnswer: vi.fn(), onWait: vi.fn(), onDone: vi.fn(), onStopPlan: vi.fn() }));
}
/** 右栏某一组的那段 HTML；组里不套 section。没有这一组是空串。 */
const group = (html: string, key: string) => new RegExp(`<section[^>]*data-group="${key}".*?</section>`, 's').exec(html)?.[0] ?? '';
const count = (html: string, part: string) => html.split(part).length - 1;
const badge = (waitingCount: number, fresh = 0) => renderToStaticMarkup(createElement(Signal, { waiting: waitingCount, fresh }));

/** 固定种子：红了能原样重放。 */
function random(seed: number) {
  const next = () => {
    seed = seed + 0x6D2B79F5 | 0;
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
  const pick = <T>(list: readonly T[]) => list[Math.floor(next() * list.length)] as T;
  const chance = (p: number) => next() < p;
  return { pick, chance };
}

function scene(seed: number): Data {
  const { pick, chance } = random(seed);
  const times = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
  const tasks = times(pick([0, 0, 1, 1, 2, 3]), i => {
    const ticket_status = pick(['open', 'running', 'waiting_user', 'ended', 'ended'] as const);
    const waiting_on = pick([undefined, undefined, 'question', 'blocked', 'delegating', 'paused'] as const);
    return task({ id: `t${i}`, title: `任务${i}`, ticket_status, ...waiting_on && { waiting_on },
      status: pick(['queued', 'starting', 'running', 'stop_requested', 'stopped', 'completed', 'failed', 'unknown'] as const),
      ...ticket_status === 'ended' && { outcome: pick(['done', 'failed', 'cancelled'] as const), accepted_at: pick([null, '2026-12-20T00:00:00Z']), ended_at: '2026-12-20T00:00:00Z' },
      ...chance(0.2) && { bot: { id: 'b', name: '研究员' } as NonNullable<TaskView['bot']> },
      ...chance(0.15) && { taken_over_by: { id: 'next', worker: 'codex' } } });
  });
  const inbox = times(pick([0, 0, 1, 1, 2, 3]), i => {
    const kind = pick(['approval', 'question', 'alert', 'wait'] as const);
    const base = card({ id: `i${i}`, kind, status: chance(0.8) ? 'open' : 'resolved', created_at: pick(['2026-12-19T00:00:00Z', '2026-12-21T00:00:00Z']) });
    if (kind === 'wait') return { ...base, wait: { id: `w${i}`, title: '订机票', missing: '还差日期', asked_at: base.created_at, due: null, event_id: 'ev', ask_event_id: null } };
    if (kind === 'alert' && chance(0.2)) return { ...base, ref_id: 'channel:feishu' };
    // gone：卡指着一张列表里没有的票。
    const ticket = pick([null, 'gone', ...tasks.map(t => t.id), ...tasks.map(t => t.id)]);
    if (ticket === null) return base;
    return chance(0.3) ? { ...base, kind: 'alert' as const, recovery: { ticket_id: ticket, actions: [] } } : { ...base, context: of(ticket) };
  });
  const channels = (['feishu', 'telegram', 'whatsapp', 'weixin'] as const).filter(() => chance(0.2))
    .map(id => channel(id, pick(['off', 'off', 'connecting', 'connected', 'connected', 'connected', 'needs_binding', 'needs_scan', 'disconnected'] as const)));
  const taskConvs = times(pick([0, 0, 0, 1, 2]), i => conv(`c${i}`, pick(['idle', 'running', 'failed'] as const)));
  const refs = [...tasks.map(t => ({ kind: 'task' as const, id: t.id })), ...taskConvs.map(c => ({ kind: 'conversation' as const, id: c.id }))];
  const items = refs.flatMap((ref): PanelItem[] => chance(0.75) ? [] : [{ ...ref, pinned: chance(0.5), dismissed_at: chance(0.5) ? '2026-12-20T00:00:00Z' : null }]);
  return { tasks, inbox, channels, taskConvs, items, skills: pick([0, 0, 0, 0, 2]) };
}

it('黄点亮当且仅当清单不为空；角标、标题、右栏「待处理」是同一批', () => {
  const seen = new Set<string>();
  let lit = 0, dark = 0, darkWithOpenCard = 0;
  for (let seed = 1; seed <= 1500; seed++) {
    const data = scene(seed);
    const { list } = waiting(data);
    const n = list.length;
    const at = `seed ${seed}`;
    list.forEach(e => seen.add(e.kind));
    if (n > 0) lit++; else { dark++; if (data.inbox?.some(i => i.status === 'open')) darkWithOpenCard++; }

    expect(!!needsYou(list), at).toBe(n > 0);
    const html = badge(n, seed % 3);
    expect(html.includes('data-tone="warn"'), at).toBe(n > 0);
    if (n > 0) expect(/>(\d+)<\/span>/.exec(html)?.[1], at).toBe(String(n));

    // 置顶的画在置顶组，别的都在「待处理」组；两处加起来一件不多一件不少。
    const pinned = list.filter(e => data.items?.some(i => i.pinned && (e.kind === 'task' ? i.kind === 'task' && i.id === e.task.id : e.kind === 'conversation' && i.kind === 'conversation' && i.id === e.conv.id)));
    const page = pane(data); const section = group(page, 'waiting'); const here = n - pinned.length;
    expect(section === '', at).toBe(here === 0);
    if (here > 0) expect(/待处理<span class="ws-count">(\d+)</.exec(section)?.[1], at).toBe(String(here));
    expect(count(section, 'data-wait="') + count(section, '<li'), at).toBe(here);
    for (const e of pinned) expect(count(group(page, 'pinned'), e.kind === 'task' ? `data-row-task="${e.task.id}"` : e.kind === 'conversation' ? `data-row-conv="${e.conv.id}"` : '?'), at).toBe(1);
  }
  // 生成器得两头都踩到，尤其是「有开着的卡、清单却是空的」，不然这条白测。
  expect(lit).toBeGreaterThan(100);
  expect(dark).toBeGreaterThan(50);
  expect(darkWithOpenCard).toBeGreaterThan(20);
  expect([...seen].sort()).toEqual(['channel', 'conversation', 'inbox', 'skills', 'task']);
// 上千次整页渲染，机器忙时默认的 5 秒不够。
}, 30_000);

describe('清单里有什么', () => {
  it.each<[ChannelState, string]>([['needs_scan', '待扫码'], ['needs_binding', '待绑定'], ['disconnected', '连接已断开']])('渠道 %s：进清单，行上和标题都写「%s」', (state, word) => {
    const data = { channels: [channel('weixin', state, '微信')] };
    expect(needsYou(waiting(data).list)).toBe(`微信${word}`);
    const section = group(pane(data), 'waiting');
    expect(section).toContain('data-row-channel="weixin"');
    expect(section).toContain(word);
  });

  it.each<ChannelState>(['connecting', 'off', 'connected'])('渠道 %s：不用主人动手，不进', state => {
    expect(waiting({ channels: [channel('weixin', state)] }).list).toEqual([]);
  });

  it('主人自己断开的渠道：不进清单，右栏没有它那一行', () => {
    const data = { channels: [{ ...channel('telegram', 'off', 'Telegram'), paused: true as const }] };
    expect(waiting(data).list).toEqual([]);
    expect(needsYou(waiting(data).list)).toBeNull();
    expect(pane(data)).not.toContain('data-row-channel');
  });

  it('掉线渠道另记的那条提醒不重复算', () => {
    const data = { inbox: [card({ kind: 'alert', ref_id: 'channel:feishu' })], channels: [channel('feishu', 'disconnected', '飞书')] };
    expect(waiting(data).list).toHaveLength(1);
    expect(needsYou(waiting(data).list)).toBe('飞书连接已断开');
  });

  it('一件说具体的，两件以上说件数，没有就不说', () => {
    const said = (inbox: InboxItem[]) => needsYou(waiting({ inbox }).list);
    expect(said([])).toBeNull();
    expect(said([card({ status: 'resolved' })])).toBeNull();
    expect(said([card()])).toBe('待批准');
    expect(said([card({ kind: 'question' })])).toBe('待回答');
    expect(said([card({ kind: 'alert' })])).toBe('待确认');
    expect(said([card(), card({ id: 'q', kind: 'question' })])).toBe('2 件事待处理');
  });

  it('被接手的旧任务、主人暂停的任务，挂着的卡不进', () => {
    const inbox = [card({ context: of('t') })];
    expect(waiting({ tasks: [task({ taken_over_by: { id: 'next', worker: 'codex' } })], inbox }).list).toEqual([]);
    expect(waiting({ tasks: [task({ waiting_on: 'paused' })], inbox }).list).toEqual([]);
  });

  it('元在替主人答工人的：没有卡不进、归进行中；有审批卡就进', () => {
    const t = task({ waiting_on: 'delegating' });
    expect(waiting({ tasks: [t] }).list).toEqual([]);
    expect(group(pane({ tasks: [t] }), 'running')).toContain('工人提了问题，元正在处理');
    expect(waiting({ tasks: [t], inbox: [card({ context: of('t') })] }).list.map(e => e.kind)).toEqual(['task']);
  });

  it('置顶的待处理任务照样算件数，画在置顶组、不重复出现', () => {
    const data = { tasks: [task()], items: [{ kind: 'task' as const, id: 't', pinned: true, dismissed_at: null }] };
    expect(waiting(data).list).toHaveLength(1);
    const html = pane(data);
    expect(group(html, 'pinned')).toContain('data-row-task="t"');
    expect(group(html, 'waiting')).toBe('');
    expect(count(html, 'data-row-task="t"')).toBe(1);
  });

  it('从列表移除的不进；移除之后又来的卡让它回来', () => {
    const items: PanelItem[] = [{ kind: 'task', id: 't', pinned: false, dismissed_at: '2026-12-20T00:00:00Z' }];
    const before = waiting({ tasks: [task()], items, inbox: [card({ context: of('t'), created_at: '2026-12-19T00:00:00Z' })] });
    expect(before.list).toEqual([]);
    expect(before.hidden).toHaveLength(1);
    const after = { tasks: [task()], items, inbox: [card({ context: of('t'), created_at: '2026-12-21T00:00:00Z' })] };
    expect(waiting(after).list).toHaveLength(1);
    expect(group(pane(after), 'waiting')).toContain('data-row-task="t"');
  });
});

describe('哪些任务算有新进展', () => {
  const fresh = (tasks: TaskView[], plans: PlanView[] = [], items: PanelItem[] = []) => [...freshTasks(groupTasks(tasks, []), plans, items, () => [] as WorkerEvent[], () => true)].sort();
  const plan = (status: PlanView['status'], steps: [string, 'running' | 'passed'][]): PlanView => ({ id: 'p', turn_id: 'u', title: '搬家', status, stop_reason: null, rev: 1, revisions: [],
    steps: steps.map(([ticket_id, state]) => ({ key: ticket_id, title: ticket_id, expect: '', worker: 'fake', model: null, effort: null, after: [], status: state, ticket_id, redo_of: null, note: null })) });

  it('做完待标记的算；标记完成、收了尾的算看过', () => {
    expect(fresh([done({ id: 'wait' }), done({ id: 'accepted', accepted_at: '2026-12-20T00:00:00Z' })])).toEqual(['wait']);
  });

  it('移除之后又来的卡让它回到清单，它的新进展也跟着算', () => {
    const items: PanelItem[] = [{ kind: 'task', id: 't', pinned: false, dismissed_at: '2026-12-20T00:00:00Z' }];
    const at = (created_at: string) => [...freshTasks(groupTasks([task()], [card({ context: of('t'), created_at })]), [], items, () => [], () => true)];
    expect(at('2026-12-19T00:00:00Z')).toEqual([]);
    expect(at('2026-12-21T00:00:00Z')).toEqual(['t']);
  });

  it('被接手的旧任务、从列表移除的不算', () => {
    const items: PanelItem[] = [{ kind: 'task', id: 'removed', pinned: false, dismissed_at: '2026-12-20T00:00:00Z' }];
    expect(fresh([done({ id: 'old', taken_over_by: { id: 'next', worker: 'codex' } }), done({ id: 'removed' }), done({ id: 'kept' })], [], items)).toEqual(['kept']);
  });

  it('进行中计划里在跑的步骤算', () => {
    const step = task({ id: 'step', status: 'running', ticket_status: 'running', plan: { id: 'p', key: 'step', held: true } });
    expect(fresh([step], [plan('active', [['step', 'running']])])).toEqual(['step']);
  });

  it('走完的清单只算最后待标记的那件', () => {
    const first = done({ id: 'first', plan: { id: 'p', key: 'first', held: true } });
    const last = done({ id: 'last', plan: { id: 'p', key: 'last', held: false } });
    expect(fresh([first, last], [plan('done', [['first', 'passed'], ['last', 'passed']])])).toEqual(['last']);
  });
});

describe('角标', () => {
  const html = (w: number, f: number) => badge(w, f);

  it('只有待处理：带件数的黄角标', () => {
    expect(html(2, 0)).toContain('data-tone="warn"');
    expect(html(2, 0)).toContain('title="2 件待处理"');
    expect(html(2, 0)).toContain('>2</span>');
  });

  it('只有新进展：一个不带数字的点，停上去说几件', () => {
    expect(html(0, 1)).not.toContain('data-tone');
    expect(html(0, 1)).toContain('title="1 件有新进展"');
    expect(html(0, 1)).toMatch(/><\/span>$/);
  });

  it('两样都有：画黄角标，悬停和读屏把两样都说出来', () => {
    const said = '2 件待处理 · 3 件有新进展';
    expect(signalText({ waiting: 2, fresh: 3 })).toBe(said);
    expect(html(2, 3)).toContain('data-tone="warn"');
    expect(html(2, 3)).toContain(`aria-label="${said}"`);
    expect(html(2, 3)).toContain(`title="${said}"`);
    expect(html(2, 3)).toContain('>2</span>');
  });

  it('都没有：什么都不画', () => {
    expect(html(0, 0)).toBe('');
    expect(signalText({ waiting: 0, fresh: 0 })).toBe('');
  });

  it('超过 99 写 99+，悬停仍是实数', () => {
    expect(html(100, 0)).toContain('>99+</span>');
    expect(html(100, 0)).toContain('title="100 件待处理"');
    expect(html(99, 0)).toContain('>99</span>');
  });
});
