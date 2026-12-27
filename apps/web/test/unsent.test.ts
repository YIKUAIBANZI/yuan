// 发件、停、切对话在状态这一层的结果。
import { expect, it, vi } from 'vitest';

vi.mock('react', async original => ({ ...await original<typeof import('react')>(), useRef: (current: unknown) => ({ current }), useCallback: (f: unknown) => f }));
import { MAIN_CONV } from '@yuan/shared';
import { useChatIO } from '../src/chat-io.ts';
import { chatReducer, initialState, type Action, type ChatState } from '../src/chat-state.ts';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const page = (...texts: string[]) => ({ notes: {}, pending: [], status: 'idle', messages: texts.map((text, i) => ({ event_id: text, actor: 'yuan', text, device_seq: i + 1 })) });

function mount(read: (path: string, init?: RequestInit) => Promise<Response>) {
  let state: ChatState = initialState;
  const warn = vi.fn();
  const dispatch = (action: Action) => { state = chatReducer(state, action); };
  const io = useChatIO({ read, dispatch, known: { current: null }, arrived: { current: new Set() }, conv: MAIN_CONV, warn });
  return { io, warn, dispatch, state: () => state, shown: () => state.messages.map(m => m.text) };
}
const offline = () => Promise.reject(new TypeError('Failed to fetch'));

it('切走之后才失败的话记在原来那条对话上，切来切去都在，带着引用和标记', async () => {
  let fail!: () => void;
  const { io, state } = mount(async (_path, init) => init?.method === 'POST' ? new Promise<Response>((_, reject) => { fail = () => reject(new TypeError('Failed to fetch')); }) : json(page()));
  const sending = io.post(MAIN_CONV, 'l1', '主线的话', undefined, [], [], 'e-quoted', undefined, [{ type: 'skill', id: 's', offset: 0, length: 2 } as never]);
  await flush();
  await io.switchTo('B');
  fail(); await sending;
  await io.switchTo(MAIN_CONV);
  expect(state().outbox).toMatchObject([{ localId: 'l1', state: 'unconfirmed', replyTo: 'e-quoted', entities: [{ id: 's' }] }]);
  expect(state().outbox[0]).not.toHaveProperty('conv');
});

it('快照里带着这句的 client_id：换对话回来用整页换上时也不再冒出来', () => {
  const failed = chatReducer(chatReducer(initialState, { type: 'sendStart', localId: 'l1', text: 'x' }), { type: 'sendFail', localId: 'l1', state: 'unconfirmed' });
  const snapshot = { ...page(), messages: [{ event_id: 'e', actor: 'banz' as const, text: 'x', client_id: 'l1' }] };
  expect(chatReducer(failed, { type: 'latest', snapshot: snapshot as never }).outbox).toEqual([]);
});

it('切回去先画上次读到的；拉不到就一直是它，不抛错', async () => {
  let up = true;
  const { io, shown, state } = mount(async path => up ? json(page(path.includes('conv=B') ? 'B 的话' : '主线的话')) : offline());
  await io.refresh();
  await io.switchTo('B');
  up = false;
  await io.switchTo(MAIN_CONV);
  expect(shown()).toEqual(['主线的话']);
  expect(state().unreached).toBe(true);
});

it('没去过的对话拉不到：记下没连上，拉到了就清掉', async () => {
  let up = false;
  const { io, shown, state } = mount(async () => up ? json(page('来了')) : offline());
  await io.switchTo('C');
  expect([shown(), state().unreached]).toEqual([[], true]);
  up = true; await io.refresh(true);
  expect([shown(), state().unreached]).toEqual([['来了'], false]);
});

it('切走又切回：先发出的那次读晚到，不盖掉新的', async () => {
  const held: ((r: Response) => void)[] = [];
  const { io, shown } = mount(() => new Promise<Response>(resolve => held.push(resolve)));
  void io.switchTo('A'); void io.switchTo('B'); void io.switchTo('A');
  held[2]?.(json(page('新的'))); await flush();
  held[0]?.(json(page('旧的'))); await flush();
  expect(shown()).toEqual(['新的']);
});

it('点停：停下来之前记着「在停」，回了就清；没送到说一句，能再点', async () => {
  let answer!: (ok: boolean) => void;
  const { io, warn, state } = mount(async path => path === '/api/agent/stop'
    ? new Promise<Response>((resolve, reject) => { answer = ok => ok ? resolve(json({ result: 'stopped' })) : reject(new TypeError('Failed to fetch')); })
    : json(page()));
  io.stop();
  expect(state().stopping).toBe(MAIN_CONV);
  answer(false); await flush();
  expect(state().stopping).toBeUndefined();
  expect(warn).toHaveBeenLastCalledWith('停止请求未送达，请重试');
  io.stop(); answer(true); await flush();
  expect(warn).toHaveBeenLastCalledWith('');
  expect(state().stopping).toBeUndefined();
});

it('停掉的那一轮收尾：不算没办成，也不再「在停」', () => {
  const stopping = chatReducer(chatReducer(initialState, { type: 'delta', delta: { turn_id: 't', offset: 0, text: '说到一' } }), { type: 'stopStart', conv: MAIN_CONV });
  const after = chatReducer(stopping, { type: 'done', done: { turn_id: 't', event_id: null, text: '', ok: true, stopped: true } });
  expect([after.status, after.failureText, after.stopping, after.stream]).toEqual(['idle', null, undefined, null]);
});
