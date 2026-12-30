import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BotProposal, BotView, ProposalState } from '@yuan/shared';
const h = vi.hoisted(() => ({ values: [] as unknown[], cursor: 0 }));
vi.mock('react', async original => ({ ...await original<typeof import('react')>(),
  useCallback: (f: unknown) => f,
  useState: (initial: unknown) => { const i = h.cursor++; if (!(i in h.values)) h.values[i] = initial; return [h.values[i], (v: unknown) => { h.values[i] = typeof v === 'function' ? (v as (p: unknown) => unknown)(h.values[i]) : v; }]; },
}));
import { BotProposalCard } from '../src/bot-proposal.tsx';
import { useBots } from '../src/bots.ts';
import { ChatLog } from '../src/chat-log.tsx';
import { chatReducer, initialState } from '../src/chat-state.ts';
import type { ChatMessage, ChatState } from '../src/chat-state.ts';

beforeEach(() => { h.values = []; h.cursor = 0; });

const researcher: BotProposal = { id: 'p1', name: '研究员', role: '查资料、做对比、出结论', skills: ['竞品调研', '资料核对'] };
const said = (id: string, seq: number, proposal: BotProposal): ChatMessage =>
  ({ event_id: id, actor: 'yuan', text: '要不要设一个研究员？', device_seq: seq, occurred_at: '2026-12-05T10:00:00.000Z', turn_id: `t${seq}`, bot_proposal: proposal });
const snap = (messages: ChatMessage[]) => chatReducer(initialState, { type: 'snapshot', snapshot: { messages, notes: {}, pending: [], status: 'idle' } });
const noop = () => {};
// 只看卡那一块：上面那句话自己带评分钮。
const render = (state: ChatState, proposals: ProposalState[]) => { h.cursor = 0; const html = renderToStaticMarkup(createElement(ChatLog, ({ state, dispatch: noop, name: '元', read: noop, tasks: [], threads: [],
  grouped: { loose: [], running: [], pending: [], ended: [], itemsOf: () => [] }, eventsOf: () => [], fresh: () => false,
  viewingId: null, previewId: null, known: { current: null }, arrived: { current: new Set() }, brainLabel: () => null,
  reactions: {}, onReact: noop, onJump: noop, taskConvs: [], plans: [], onPlan: noop, workerLabel: (id: string) => id, accepts: {}, reportedState: (r: { state: string }) => r.state, onAccept: noop, onDoubt: noop, changes: [], onUndo: noop, receipts: {},
  onRetry: noop, onReply: noop, onFile: noop, onTask: noop, onSteer: noop, onConv: noop, bots: { proposals, approve: noop, reject: noop }, skillCards: [], onSkill: noop, failed: false, typing: false }) as unknown as Parameters<typeof ChatLog>[0]));
  return html.slice(html.indexOf('<article class="bot-proposal')); };

describe('元那句话下面的提议卡', () => {
  it('快照里带着提议的那条，ChatMessage 也带着', () => {
    const state = snap([said('y1', 1, researcher)]);
    expect(state.messages[0]?.bot_proposal).toEqual(researcher);
    const older = chatReducer(state, { type: 'page', dir: 'older', edge: 1, snapshot: { messages: [said('y0', 0, { ...researcher, id: 'p0' })], notes: {}, pending: [], status: 'idle' } });
    expect(older.messages.map(m => m.bot_proposal?.id)).toEqual(['p0', 'p1']);
  });

  it('proposals 里查不到这条当没定：一张卡，头像、名字、负责什么、技能、两个钮', () => {
    const html = render(snap([said('y1', 1, researcher)]), []);
    expect(html).toContain('data-proposal="p1"');
    expect(html).toContain('data-state="open"');
    for (const word of ['研究员', '查资料、做对比、出结论', '<li>竞品调研</li>', '<li>资料核对</li>', '>忽略</button>', '>创建</button>']) expect(html).toContain(word);
  });

  it('没有技能就不画小签那一行', () => {
    expect(render(snap([said('y1', 1, { ...researcher, skills: [] })]), [])).not.toContain('bot-proposal-skills');
  });

  it('建了收成一行，点了去它的对话；归档了只是一行字；不用了是一行灰字', () => {
    const created = render(snap([said('y1', 1, researcher)]), [{ id: 'p1', name: '研究员', state: 'created', conv: 'cv-1' }]);
    expect(created).toContain('data-state="created"');
    expect(created).toContain('data-to="cv-1"');
    expect(created).not.toContain('>创建</button>');
    const gone = render(snap([said('y1', 1, researcher)]), [{ id: 'p1', name: '研究员', state: 'created' }]);
    expect(gone).toContain('data-state="created"');
    expect(gone).not.toContain('<button');
    const declined = render(snap([said('y1', 1, researcher)]), [{ id: 'p1', name: '研究员', state: 'declined' }]);
    expect(declined).toContain('data-state="declined"');
    expect(declined).toContain('已取消创建「研究员」');
    expect(declined).not.toContain('<button');
  });
});

type E = ReactElement<{ children?: unknown; onClick?: () => void; disabled?: boolean; role?: string }>;
const nodes = (x: unknown): E[] => Array.isArray(x) ? x.flatMap(nodes) : x && typeof x === 'object' && 'props' in x ? [x as E, ...nodes((x as E).props.children)] : [];
const button = (tree: unknown, name: string) => nodes(tree).find(e => e.type === 'button' && e.props.children === name) as E;

describe('点卡上的钮', () => {
  it('点「创建」两个钮都不能再点；重名时卡上说那句话，钮恢复', async () => {
    let fail!: (e: Error) => void;
    const bots = { proposals: [], approve: () => new Promise<BotView>((_, reject) => { fail = reject; }), reject: async () => {} };
    const card = () => { h.cursor = 0; return BotProposalCard({ proposal: researcher, bots, onOpen: noop }); };
    button(card(), '创建').props.onClick?.();
    expect([button(card(), '创建').props.disabled, button(card(), '忽略').props.disabled]).toEqual([true, true]);
    fail(new Error('已经有叫「研究员」的了'));
    await new Promise(r => setTimeout(r, 0));
    const after = card();
    expect(nodes(after).find(e => e.props.role === 'alert')?.props.children).toBe('已经有叫「研究员」的了');
    expect(button(after, '创建').props.disabled).toBe(false);
  });
});

describe('useBots 里的提议', () => {
  const view: BotView = { id: 'bot1', name: '研究员', role: '查资料', skills: [], mcp: [], worker: null, conv: 'cv-1', brain: null, look: null, pulse: { enabled: true, last_at: null, runs: [] }, folder: { path: '/w/bots/研究员', label: '/w/bots/研究员', custom: false } };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const hook = (read: (path: string, init?: RequestInit) => Promise<Response>) => { h.cursor = 0; return useBots(read as never); };
  const flush = () => new Promise(r => setTimeout(r, 0));

  it('旧 core 不给 proposals：当空', async () => {
    const read = vi.fn(async () => json({ bots: [view] }));
    hook(read).refresh();
    await flush();
    expect(hook(read).proposals).toEqual([]);
    expect(hook(read).list).toEqual([view]);
  });

  it('「创建」成了这条就地变成建了，带上它的对话；「不用」成了变成不用', async () => {
    const read = vi.fn(async (path: string) => path === '/api/bots' ? json({ bots: [], proposals: [{ id: 'p1', name: '研究员', state: 'open' }, { id: 'p2', name: '设计师', state: 'open' }] })
      : path.endsWith('/approve') ? json(view) : new Response(null, { status: 204 }));
    hook(read).refresh();
    await flush();
    await expect(hook(read).approve('p1')).resolves.toEqual(view);
    await hook(read).reject('p2');
    expect(read).toHaveBeenCalledWith('/api/bots/proposals/p1/approve', { method: 'POST', body: '{}' });
    expect(read).toHaveBeenCalledWith('/api/bots/proposals/p2/reject', { method: 'POST', body: '{}' });
    const bots = hook(read);
    expect(bots.proposals).toEqual([{ id: 'p1', name: '研究员', state: 'created', conv: 'cv-1' }, { id: 'p2', name: '设计师', state: 'declined' }]);
    expect(bots.list).toEqual([view]);
  });

  it('重名回 409：抛 core 那句话，提议不动', async () => {
    const read = vi.fn(async (path: string) => path === '/api/bots' ? json({ bots: [], proposals: [{ id: 'p1', name: '研究员', state: 'open' }] }) : json({ error: '已经有叫「研究员」的了' }, 409));
    hook(read).refresh();
    await flush();
    await expect(hook(read).approve('p1')).rejects.toThrow('已经有叫「研究员」的了');
    expect(hook(read).proposals).toEqual([{ id: 'p1', name: '研究员', state: 'open' }]);
  });
});
