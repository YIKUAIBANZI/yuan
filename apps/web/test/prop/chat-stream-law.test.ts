// 聊天列：不管事件怎么交错，步骤行、流出来的字、没发成的话、发给谁，都得守住。
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, test, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('../intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
vi.mock('../../src/steps-line.tsx', () => ({ StepsLine: ({ steps }: { steps: { turn_id: string }[] }) => steps.length ? createElement('i', { 'data-steps-of': steps[0]?.turn_id }) : null }));

import { MAIN_CONV } from '@yuan/shared';
import { ChatLog } from '../../src/chat-log.tsx';
import { Outgoing } from '../../src/chat-parts.tsx';
import { chatReducer, initialState, placeOutbox, type Action, type ChatMessage, type ChatState, type LocalMessage, type Snapshot } from '../../src/chat-state.ts';
import { useChat, useChatLog } from '../../src/board/use-chat.ts';
import { placeSys } from '../../src/format.ts';
import { click, nodes, renderHook, text as textOf } from '../intro-harness.ts';
import { forAll, type Draw } from '../../../core/test/prop/kit.ts';
import { fakeStorage } from './fake-storage.ts';

const msg = (event_id: string, seq: number, over: Partial<ChatMessage> = {}): ChatMessage => ({ event_id, actor: 'yuan', text: `话${event_id}`, device_seq: seq, occurred_at: '2026-01-01T00:00:00Z', ...over });
const noop = () => {};
const logProps = (state: ChatState) => ({
  state, dispatch: noop, name: '元', read: async () => new Response('{}'), tasks: [], threads: [], grouped: { loose: [], running: [], pending: [], ended: [], itemsOf: () => [] },
  eventsOf: () => [], fresh: () => false, viewingId: null, previewId: null, known: { current: null }, arrived: { current: new Set<string>() }, brainLabel: () => null,
  reactions: {}, onReact: noop, changes: [], onUndo: noop, receipts: {}, onRetry: noop, onReply: noop, onJump: noop, onFile: noop, onTask: noop, onSteer: noop,
  onAbout: () => null, onConv: noop, convOf: () => null, taskConvs: [], bots: { proposals: [], approve: noop, reject: noop, routines: [], addRoutine: noop, tryRoutine: noop, rejectRoutine: noop },
  schedules: [], onSchedule: noop, plans: [], onPlan: noop, workerLabel: (id: string) => id, skillCards: [], onSkill: noop, onChoice: noop, failed: false, typing: false, onReload: noop, onFix: noop,
});
const html = (state: ChatState) => renderToStaticMarkup(createElement(ChatLog, logProps(state) as never));

/** 一段对话：每轮主人几句、元至多一句回话，外加任意几个点在主人话上的表情（core 一轮只落一句回话，表情可以有好几个）。 */
function turns(d: Draw) {
  const messages: ChatMessage[] = []; const shape: { spoken: boolean; reactions: number }[] = []; let seq = 0;
  const count = d.int(1, 3);
  for (let t = 0; t < count; t++) {
    const mine = d.list(() => null, 1, 3).map((_, i) => msg(`u${t}-${i}`, ++seq, { actor: 'banz' }));
    messages.push(...mine);
    const spoken = d.bool(); const reactions = d.int(0, mine.length);
    const outs = [...spoken ? [msg(`y${t}`, 0, { turn_id: `t${t}` })] : [], ...mine.slice(0, reactions).map((m, i) => msg(`r${t}-${i}`, 0, { turn_id: `t${t}`, reaction_to: m.event_id, text: '👍' }))];
    while (outs.length) messages.push({ ...outs.splice(d.int(0, outs.length - 1), 1)[0] as ChatMessage, device_seq: ++seq });
    shape.push({ spoken, reactions });
  }
  return { messages, shape };
}
const stepRows = (messages: ChatMessage[], n: number) => {
  const steps = Object.fromEntries(Array.from({ length: n }, (_, t) => [`t${t}`, [{ id: `s${t}`, turn_id: `t${t}`, seq: 1, tool: 'bash', verb: '跑', title: 'x', status: 'done' }]]));
  const out = html({ ...initialState, messages, steps } as ChatState);
  return Array.from({ length: n }, (_, t) => out.split(`data-steps-of="t${t}"`).length - 1);
};

it('一轮里有回话或只有一个表情时，这一轮的步骤行恰好画一次', async () => {
  let both = 0;
  await forAll(turns, ({ messages, shape }) => {
    const rows = stepRows(messages, shape.length);
    shape.forEach((s, t) => {
      if (s.spoken && s.reactions) both++;
      if (s.spoken || s.reactions === 1) expect(rows[t]).toBe(1);
    });
  }, { runs: 150 });
  expect(both).toBeGreaterThan(40);
});

test.fails('任意消息列表里每一轮的步骤行最多画一次（反例：一轮只回了两个表情、没有回话，画两次）', async () => {
  await forAll(turns, ({ messages, shape }) => { for (const n of stepRows(messages, shape.length)) expect(n).toBeLessThanOrEqual(1); }, { runs: 150 });
});

it('流式回复切成几段，每段的字等于整条按边界切出来的那截，整列每画一次只拼一次整条', async () => {
  let multi = 0;
  await forAll((d) => ({ chunks: d.list(() => d.pick(['甲乙', '丙', '丁戊己', '庚辛壬癸']), 2, 14), cuts: d.list(() => d.int(1, 40), 0, 4) }), ({ chunks, cuts }) => {
    const full = chunks.join('');
    const froms = [0, ...[...new Set(cuts)].filter(c => c < full.length).sort((a, b) => a - b)];
    let joins = 0;
    const counted = Object.assign([...chunks], { join: (s?: string) => { joins++; return Array.prototype.join.call(chunks, s); } });
    const stream = { turnId: `t${full}${froms}`, chunks: counted, length: full.length, parts: froms.map(from => ({ from, since: { seq: 0, local: [] } })) };
    const out = html({ ...initialState, messages: [msg('u', 1, { actor: 'banz' })], status: 'running', stream } as ChatState);
    const shown = [...out.matchAll(/<article class="msg msg-yuan"[^>]*>(.*?)<\/article>/g)].map(m => (m[1] as string).replace(/<span class="visually-hidden">[^<]*<\/span>/, '').replace(/<[^>]*>/g, ''));
    expect(shown).toEqual(froms.map((from, i) => full.slice(from, froms[i + 1] ?? full.length)));
    expect(joins).toBe(1);
    if (froms.length > 1) multi++;
  }, { runs: 120 });
  expect(multi).toBeGreaterThan(60);
});

type Ev = { kind: 'delta'; offset: number; text: string } | { kind: 'done' } | { kind: 'snap'; committed: boolean; type: 'snapshot' | 'tail' };
/** 一轮的事件：字按序到（可能重复送），done 和带正式回复的快照谁先都行，中间夹着还没有回复的旧快照。 */
function oneTurn(d: Draw, early: boolean) {
  const chunks = d.list(() => d.pick(['好的', '我看看', '。', '完了']), 1, 6);
  const events: Ev[] = [];
  let offset = 0;
  for (const text of chunks) {
    events.push({ kind: 'delta', offset, text });
    offset += text.length;
    if (d.bool()) { const again = d.pick(events.filter(e => e.kind === 'delta' && e.offset > 0).concat(events.at(-1) as Ev)); if (again.kind === 'delta' && again.offset > 0) events.push(again); }
    if (d.bool()) events.push({ kind: 'snap', committed: false, type: d.pick(['snapshot', 'tail'] as const) });
  }
  const tail: Ev[] = d.list(() => ({ kind: 'snap', committed: true, type: d.pick(['snapshot', 'tail'] as const) }) as Ev, 1, 3);
  tail.splice(early ? d.int(0, tail.length) : 0, 0, { kind: 'done' });
  return { events: [...events, ...tail], full: chunks.join('') };
}
function replay({ events, full }: ReturnType<typeof oneTurn>, check: (shown: number, done: boolean, committed: boolean) => void) {
  const user = msg('u', 1, { actor: 'banz' }); const reply = msg('a', 2, { turn_id: 't', text: full });
  let state = chatReducer(initialState, { type: 'latest', snapshot: { messages: [user], notes: {}, pending: [], status: 'idle' } as Snapshot });
  let done = false; let committed = false; let streamed = 0;
  for (const e of events) {
    if (e.kind === 'delta') state = chatReducer(state, { type: 'delta', delta: { turn_id: 't', offset: e.offset, text: e.text } });
    else if (e.kind === 'done') { done = true; state = chatReducer(state, { type: 'done', done: { turn_id: 't', event_id: 'a', text: full, ok: true } }); }
    else {
      committed ||= e.committed;
      const snapshot = { messages: committed ? [user, reply] : [user], notes: {}, pending: [], status: committed ? 'idle' : 'running' } as Snapshot;
      state = chatReducer(state, e.type === 'tail' ? { type: 'tail', snapshot, after: 0 } : { type: 'snapshot', snapshot });
    }
    if (state.stream) { expect(state.stream.length).toBeGreaterThanOrEqual(streamed); streamed = state.stream.length; }
    check((state.stream ? 1 : 0) + state.messages.filter(m => m.event_id === 'a').length, done, committed);
  }
}

it('流过的字从第一段起一直在，说完且快照带到后恰好一份，中途不变短', async () => {
  let late = 0;
  await forAll((d) => oneTurn(d, true), (turn) => {
    replay(turn, (shown, done, committed) => {
      expect(shown).toBeGreaterThanOrEqual(1);
      if (done) { expect(shown).toBe(1); if (!committed) late++; }
    });
  });
  expect(late).toBeGreaterThan(50);
});

test.fails('任意到达顺序下流过的字都只显示一份（反例：带正式回复的快照比 done 先到，气泡和那句并排一会儿）', async () => {
  await forAll((d) => oneTurn(d, true), (turn) => { replay(turn, (shown) => expect(shown).toBe(1)); });
});

it('没发成的话停在发出时最后那句后面，后来的新话排在它下面，而且总能移除', async () => {
  let checked = 0;
  await forAll((d) => d.list(() => d.pick(['send', 'arrive', 'fail', 'lost', 'drop', 'ok'] as const), 1, 14), (ops) => {
    let held = [msg('m0', 1, { actor: 'banz' })];
    let state = chatReducer(initialState, { type: 'latest', snapshot: { messages: held, notes: {}, pending: [], status: 'idle' } as Snapshot });
    const sentAfter = new Map<string, string>(); let n = 0;
    const apply = (action: Action) => { state = chatReducer(state, action); };
    for (const op of ops) {
      const open = state.outbox.filter(i => i.state === 'sending').at(-1);
      if (op === 'send') { const localId = `l${++n}`; sentAfter.set(localId, held.at(-1)?.event_id as string); apply({ type: 'sendStart', localId, text: `发${n}` }); }
      if (op === 'arrive') { held = [...held, msg(`m${held.length}`, held.length + 1)]; apply({ type: 'snapshot', snapshot: { messages: held, notes: {}, pending: [], status: 'idle' } as Snapshot }); }
      if (op === 'fail' && open) apply({ type: 'sendFail', localId: open.localId, state: 'rejected', reason: '拒了' });
      if (op === 'lost' && open) apply({ type: 'sendFail', localId: open.localId, state: 'unconfirmed' });
      const placed = placeOutbox(state.messages, state.outbox);
      expect(placed.tail).toEqual([]);
      for (const item of state.outbox) expect(placed.at.get(sentAfter.get(item.localId) as string)).toContain(item);
      for (const item of state.outbox.filter(i => i.state === 'rejected' || i.state === 'unconfirmed')) {
        const tree = Outgoing({ item: item as LocalMessage, tag: true, onRetry: noop, onDiscard: () => apply({ type: 'discard', localId: item.localId }) });
        checked++;
        if (op === 'drop') { click(nodes(tree as ReactNode).find(e => e.type === 'button' && textOf(e) === '移除')); expect(state.outbox.map(i => i.localId)).not.toContain(item.localId); break; }
        expect(nodes(tree as ReactNode).some(e => e.type === 'button' && textOf(e) === '移除')).toBe(true);
      }
    }
  });
  expect(checked).toBeGreaterThan(200);
});

it('灰字提示按真实时刻排在第一条更晚的消息前面，消息时间带什么时区都一样', async () => {
  const base = Date.parse('2026-03-01T00:00:00Z');
  const zoned = (at: number, minutes: number) => `${new Date(at + minutes * 60_000).toISOString().slice(0, -1)}${minutes < 0 ? '-' : '+'}${String(Math.floor(Math.abs(minutes) / 60)).padStart(2, '0')}:${String(Math.abs(minutes) % 60).padStart(2, '0')}`;
  let before = 0;
  await forAll((d) => ({ at: d.list(() => ({ t: d.int(0, 3000), zone: d.pick([-720, -330, 0, 345, 480, 840]) }), 0, 6), sys: d.list(() => d.int(0, 3000), 1, 4) }), ({ at, sys }) => {
    const sorted = [...at].sort((a, b) => a.t - b.t);
    const messages = sorted.map((m, i) => ({ event_id: `m${i}`, occurred_at: zoned(base + m.t * 60_000, m.zone) }));
    const got = placeSys(messages, sys.map((t, i) => ({ id: `s${i}`, text: 'x', created_at: new Date(base + t * 60_000).toISOString() }) as never));
    sys.forEach((t, i) => {
      const next = sorted.findIndex(m => m.t > t);
      const where = next === -1 ? got.tail : got.before.get(`m${next}`) ?? [];
      expect(where.map(l => l.id)).toContain(`s${i}`);
      if (next !== -1) before++;
    });
  });
  expect(before).toBeGreaterThan(100);
});

let gates: (() => void)[] = [];
const gate = () => new Promise<void>(r => gates.push(r));
class GatedReader {
  result = ''; onload?: () => void; onerror?: () => void; error = null;
  readAsDataURL() { void gate().then(() => { this.result = 'data:text/plain;base64,QUJD'; this.onload?.(); }); }
}
beforeEach(() => {
  gates = [];
  vi.stubGlobal('FileReader', GatedReader);
  vi.stubGlobal('localStorage', fakeStorage());
  vi.stubGlobal('window', { setTimeout: () => 0, clearTimeout: noop, addEventListener: noop, removeEventListener: noop, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('requestAnimationFrame', () => 0);
});
afterEach(() => vi.unstubAllGlobals());
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r)); };
const convs = [MAIN_CONV, 'conv-a', 'conv-b'];

it('按下发送之后不管在哪个等待点切对话，发出去的话都还是给按下时的那条', async () => {
  let paged = 0; let switched = 0;
  await forAll((d) => ({ from: d.pick(convs), files: d.int(0, 2), stale: d.bool(), steps: d.list(() => d.pick([...convs, 'go', 'go', 'go']), 0, 8) }), async ({ from, files, stale, steps }) => {
    gates = [];
    const posted: { conv?: string; text: string }[] = [];
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    const read = async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') { posted.push(JSON.parse(init.body as string)); await gate(); return json({ event_id: 'e' }, 202); }
      if (stale && path.startsWith('/api/messages')) await gate();
      return json({ messages: [], notes: {}, pending: [], status: 'idle' });
    };
    const box = renderHook(() => { const chat = useChat(read); return { chat, log: useChatLog(read, chat, []) }; });
    const pass = async () => { gates.shift()?.(); await flush(); };
    const go = async (to: string) => { void box.result.chat.io.switchTo(to); box.result.chat.setConv(to); await flush(); };
    await go(from);
    while (gates.length) await pass();
    // 翻到了旧的那一段：发送前要先等回到最新。
    if (stale) { box.result.chat.dispatch({ type: 'window', snapshot: { messages: [msg('old', 1)], notes: {}, pending: [], status: 'idle', newer: true } as Snapshot }); paged++; }
    await flush();
    box.result.log.send('这句', undefined, Array.from({ length: files }, (_, i) => new File(['ABC'], `${i}.txt`)));
    await flush();
    for (const s of steps) { if (s === 'go') await pass(); else { await go(s); if (!posted.length && s !== from) switched++; } }
    for (let i = 0; i < 20 && (gates.length || !posted.length); i++) await pass();
    box.unmount();
    expect(posted.map(p => p.conv ?? MAIN_CONV)).toEqual([from]);
  }, { runs: 120 });
  expect(paged).toBeGreaterThan(30);
  expect(switched).toBeGreaterThan(40);
});
