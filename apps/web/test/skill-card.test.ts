import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SkillCard, SkillCardState } from '@yuan/shared';
const h = vi.hoisted(() => ({ values: [] as unknown[], cursor: 0 }));
vi.mock('react', async original => ({ ...await original<typeof import('react')>(),
  useCallback: (f: unknown) => f,
  useState: (initial: unknown) => { const i = h.cursor++; if (!(i in h.values)) h.values[i] = initial; return [h.values[i], (v: unknown) => { h.values[i] = typeof v === 'function' ? (v as (p: unknown) => unknown)(h.values[i]) : v; }]; },
}));
import { SkillCardView } from '../src/skill-card.tsx';
import { ChatLog } from '../src/chat-log.tsx';
import { chatReducer, initialState } from '../src/chat-state.ts';
import type { ChatMessage } from '../src/chat-state.ts';

beforeEach(() => { h.values = []; h.cursor = 0; });

const card: SkillCard = { id: 's1', name: '拆解选题', description: '把一篇选题文章拆成步骤', body: '1. 先看标题怎么起\n2. 再看开头三句', from: 'https://example.test/post/42' };
const said = (card: SkillCard): ChatMessage =>
  ({ event_id: 'y1', actor: 'yuan', text: '我照这篇存了一个技能。', device_seq: 1, occurred_at: '2026-12-05T10:00:00.000Z', turn_id: 't1', skill_card: card });
const noop = () => {};
const render = (cards: SkillCardState[], c = card) => { h.cursor = 0;
  const state = chatReducer(initialState, { type: 'snapshot', snapshot: { messages: [said(c)], notes: {}, pending: [], status: 'idle' } });
  const html = renderToStaticMarkup(createElement(ChatLog, ({ state, dispatch: noop, name: '元', read: noop, tasks: [], threads: [],
    grouped: { loose: [], running: [], pending: [], ended: [], itemsOf: () => [] }, eventsOf: () => [], fresh: () => false,
    viewingId: null, previewId: null, known: { current: null }, arrived: { current: new Set() }, brainLabel: () => null,
    reactions: {}, onReact: noop, onJump: noop, taskConvs: [], plans: [], onPlan: noop, workerLabel: (id: string) => id, accepts: {}, reportedState: (r: { state: string }) => r.state, onAccept: noop, onDoubt: noop, changes: [], onUndo: noop, receipts: {},
    onRetry: noop, onReply: noop, onFile: noop, onTask: noop, onSteer: noop, onConv: noop, bots: { proposals: [], approve: noop, reject: noop }, skillCards: cards, onSkill: noop, failed: false, typing: false }) as unknown as Parameters<typeof ChatLog>[0]));
  const at = html.indexOf('data-skill-card');
  return html.slice(html.lastIndexOf('<article', at)); };

describe('元照别人写的存的技能：话下面的卡', () => {
  it('快照里带着卡的那条，ChatMessage 也带着', () => {
    expect(chatReducer(initialState, { type: 'snapshot', snapshot: { messages: [said(card)], notes: {}, pending: [], status: 'idle' } }).messages[0]?.skill_card).toEqual(card);
  });

  it('cards 里查不到这张卡当没定：画正文、出处和「不要」「学」两个钮', () => {
    const html = render([]);
    expect(html).toContain('data-skill-card="s1"');
    expect(html).toContain('data-state="open"');
    for (const word of ['拆解选题', '把一篇选题文章拆成步骤', '先看标题怎么起', 'href="https://example.test/post/42"', '>忽略</button>', '>启用</button>']) expect(html).toContain(word);
  });

  it('出处不是网址就只是一行字，不做链接', () => {
    const html = render([], { ...card, from: '/Users/x/文章.md' });
    expect(html).toContain('/Users/x/文章.md');
    expect(html).not.toContain('href="/Users');
  });

  it('学了收成一行，没学收成一行灰字，都没有钮、没有正文', () => {
    const learned = render([{ id: 's1', state: 'learned' }]);
    expect(learned).toContain('data-state="learned"');
    expect(learned).toContain('已启用技能「拆解选题」');
    const declined = render([{ id: 's1', state: 'declined' }]);
    expect(declined).toContain('data-state="declined"');
    expect(declined).toContain('已忽略技能「拆解选题」');
    for (const html of [learned, declined]) { expect(html).not.toContain('<button'); expect(html).not.toContain('先看标题怎么起'); }
  });
});

type E = ReactElement<{ children?: unknown; onClick?: () => void; disabled?: boolean; role?: string }>;
const nodes = (x: unknown): E[] => Array.isArray(x) ? x.flatMap(nodes) : x && typeof x === 'object' && 'props' in x ? [x as E, ...nodes((x as E).props.children)] : [];
const button = (tree: unknown, name: string) => nodes(tree).find(e => e.type === 'button' && e.props.children === name) as E;

describe('点卡上的钮', () => {
  it('点「学」：请求打到 approve，钮在等的时候不能再点，完了通知刷新', async () => {
    let done!: () => void;
    const read = vi.fn(() => new Promise<Response>(resolve => { done = () => resolve(new Response('{}')); }));
    const onSettled = vi.fn();
    const view = () => { h.cursor = 0; return SkillCardView({ card, state: 'open', read: read as never, onSettled }); };
    button(view(), '启用').props.onClick?.();
    expect(read).toHaveBeenCalledWith('/api/skills/pending/%E6%8B%86%E8%A7%A3%E9%80%89%E9%A2%98/approve', { method: 'POST', body: '{}' });
    expect([button(view(), '启用').props.disabled, button(view(), '忽略').props.disabled]).toEqual([true, true]);
    done();
    await new Promise(r => setTimeout(r, 0));
    expect(onSettled).toHaveBeenCalled();
    expect(button(view(), '启用').props.disabled).toBe(false);
  });

  it('点「不要」打到 reject；失败时卡上说 core 那句话', async () => {
    const read = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(async () => new Response(JSON.stringify({ error: '没有这个技能' }), { status: 404 }));
    const view = () => { h.cursor = 0; return SkillCardView({ card, state: 'open', read: read as never, onSettled: noop }); };
    button(view(), '忽略').props.onClick?.();
    await new Promise(r => setTimeout(r, 0));
    expect(read.mock.calls[0]?.[0]).toMatch(/\/reject$/);
    expect(nodes(view()).find(e => e.props.role === 'alert')?.props.children).toBe('没有这个技能');
  });
});
