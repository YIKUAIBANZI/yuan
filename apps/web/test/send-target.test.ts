import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('react', async original => ({ ...await original<typeof import('react')>(), useRef: (current: unknown) => ({ current }), useCallback: (f: unknown) => f }));
import { useChatIO } from '../src/chat-io.ts';
import { chatReducer, initialState, type Action } from '../src/chat-state.ts';

// 编码附件要等：Node 没有 FileReader，换成一个放行前不出结果的。
let release: (() => void) | undefined;
class SlowReader {
  result = ''; onload?: () => void; onerror?: () => void; error = null;
  readAsDataURL() { new Promise<void>(r => { release = r; }).then(() => { this.result = 'data:text/plain;base64,QUJD'; this.onload?.(); }); }
}
const json = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });

function mount(conv: string) {
  const dispatch = vi.fn();
  const read = vi.fn(async (_path: string, init?: RequestInit) => init?.method === 'POST' ? json(202, { event_id: 'e1' }) : json(404));
  const io = useChatIO({ read, dispatch, known: { current: null }, arrived: { current: new Set() }, conv, warn: vi.fn() });
  const posted = () => read.mock.calls.filter(([, init]) => init?.method === 'POST').map(([, init]) => JSON.parse(init?.body as string) as { conv?: string; text: string; files?: { name: string }[] });
  const sends = () => dispatch.mock.calls.map(([a]) => a as { type: string }).filter(a => a.type.startsWith('send'));
  return { io, dispatch, posted, sends };
}
const file = () => new File(['ABC'], '备忘.txt', { type: 'text/plain' });
beforeEach(() => { release = undefined; vi.stubGlobal('FileReader', SlowReader); });
afterEach(() => vi.unstubAllGlobals());

it('A 附件还在编码时切到 B：话和附件照发给 A，B 的列表里没有这条的发送状态', async () => {
  const { io, dispatch, posted } = mount('A');
  const sending = io.post('A', 'l1', '给 A 的话', undefined, [file()]);
  await vi.waitFor(() => expect(release).toBeDefined());
  await io.switchTo('B');
  const resetAt = dispatch.mock.calls.findIndex(([a]) => (a as { type: string }).type === 'reset');
  release?.();
  await sending;
  expect(posted()).toHaveLength(1);
  expect(posted()[0]).toMatchObject({ conv: 'A', text: '给 A 的话', files: [{ name: '备忘.txt' }] });
  const after = dispatch.mock.calls.slice(resetAt + 1).map(([a]) => (a as { type: string }).type);
  expect(after.filter(t => t.startsWith('send'))).toEqual([]);
});

it('A 发送是在已经切到 B 之后才调用的（先等回到最新）：仍发给 A，记在 A 名下，core 收下就撤掉', async () => {
  const { io, posted, sends, dispatch } = mount('A');
  await io.switchTo('B');
  await io.post('A', 'l2', '迟到的话');
  expect(posted()).toHaveLength(1);
  expect(posted()[0]).toMatchObject({ conv: 'A', text: '迟到的话' });
  expect(sends()).toMatchObject([{ type: 'sendStart', conv: 'A', away: true }]);
  expect(dispatch.mock.calls.reduce((state, [action]) => chatReducer(state, action as Action), initialState).outbox).toEqual([]);
});

it('A 眼前就是这条对话时照常：sendStart、sendOk 都派发', async () => {
  const { io, sends } = mount('A');
  await io.post('A', 'l3', '就在这');
  expect(sends().map(a => a.type)).toEqual(['sendStart', 'sendOk']);
});
