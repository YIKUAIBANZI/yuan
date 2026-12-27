import { describe, expect, it, vi } from 'vitest';
import { createBoot } from '../src/boot.ts';
import { chatReducer, initialState, tailStart, type ChatMessage, type ChatState, type Snapshot } from '../src/chat-state.ts';

const msg = (n: number, actor: 'banz' | 'yuan', extra: Partial<ChatMessage> = {}): ChatMessage => ({ event_id: `e${n}`, actor, text: `第${n}句`, device_seq: n, ...extra });
const snapshot = (messages: ChatMessage[], extra: Partial<Snapshot> = {}): Snapshot => ({ messages, notes: {}, pending: [], status: 'idle', ...extra });
const have = [msg(1, 'banz'), msg(2, 'yuan'), msg(3, 'banz'), msg(4, 'yuan'), msg(5, 'banz')];

describe('收尾后只读缺的那一段', () => {
  it('从上一条回复读起；点了更早一句的表情就从那句读起；认不出就整段读', () => {
    expect(tailStart(have)).toBe(3);
    expect(tailStart(have, 'e1')).toBe(0);
    expect(tailStart(have, 'e5')).toBe(3);
    expect(tailStart(have, '不在手上')).toBeNull();
    expect(tailStart([msg(1, 'banz')])).toBeNull();
  });

  it('接上之后更早的原样留着，这一段以新读的为准', () => {
    const before: ChatState = { ...initialState, messages: have, older: true, notes: { e2: [{ kind: 'unknown_ticket', ticket_ref: 'x', text: '旧标注' }], e4: [{ kind: 'unknown_ticket', ticket_ref: 'y', text: '过时标注' }] } };
    const after = chatReducer(before, { type: 'tail', after: 3, snapshot: snapshot([msg(4, 'yuan', { via: 'weixin' }), msg(5, 'banz', { reactions: ['👍'] }), msg(6, 'yuan')]) });
    expect(after.messages.map((m) => m.event_id)).toEqual(['e1', 'e2', 'e3', 'e4', 'e5', 'e6']);
    expect(after.messages[0]).toBe(have[0]);
    expect(after.messages[3]?.via).toBe('weixin');
    expect(after.messages[4]?.reactions).toEqual(['👍']);
    expect(Object.keys(after.notes)).toEqual(['e2']);
    expect(after.older).toBe(true);
  });

  it('翻在更早的一段时不换消息，只更新状态', () => {
    const before: ChatState = { ...initialState, messages: have, live: false, status: 'running' };
    const after = chatReducer(before, { type: 'tail', after: 3, snapshot: snapshot([msg(9, 'yuan')]) });
    expect(after.messages).toBe(have);
    expect(after.status).toBe('idle');
  });
});

describe('首屏合着要', () => {
  const reply = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });

  it('各处的请求等同一次，各拿各的；有事发生之后自己去要', async () => {
    const boot = createBoot('main');
    const net = vi.fn(reply({ meta: { name: '元' } }));
    const first = boot.take('/api/meta', undefined, net);
    const second = boot.take('/api/meta', undefined, net);
    boot.load(net);
    boot.load(net);
    expect(await (await (first as Promise<Response>)).json()).toEqual({ name: '元' });
    expect(await (await (second as Promise<Response>)).json()).toEqual({ name: '元' });
    expect(net.mock.calls).toEqual([['/api/bootstrap?conv=main']]);
    expect(boot.take('/api/meta', undefined, net)).toBeNull();
  });

  it('写请求和不在首屏里的不归它管；缺的那份、还没这个接口的旧 core 照旧单独要', async () => {
    const boot = createBoot('main');
    const net = vi.fn(async (path: string) => path.startsWith('/api/bootstrap') ? new Response('{"error":"接口不存在"}', { status: 404 }) : new Response('{"name":"旧"}'));
    expect(boot.take('/api/messages', { method: 'POST' }, net)).toBeNull();
    expect(boot.take('/api/files', undefined, net)).toBeNull();
    const meta = boot.take('/api/meta', undefined, net);
    boot.load(net);
    expect(await (await (meta as Promise<Response>)).json()).toEqual({ name: '旧' });
  });
});
