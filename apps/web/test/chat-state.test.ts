import { describe, expect, it } from 'vitest';
import { turnView } from '../src/board/view.ts';
import { chatReducer, initialState, noteLine, placeOutbox } from '../src/chat-state.ts';
import type { Action, ChatState } from '../src/chat-state.ts';

const run = (actions: Action[], from: ChatState = initialState) => actions.reduce(chatReducer, from);
const delta = (offset: number, text: string, turn_id = 't1'): Action => ({ type: 'delta', delta: { turn_id, offset, text } });
const streamText = (state: ChatState) => state.stream?.chunks.join('');

describe('流式文本', () => {
  it('按 offset 拼接', () => {
    expect(streamText(run([delta(0, '表面'), delta(2, '淡如水')]))).toBe('表面淡如水');
  });

  it('offset=0 覆盖重试前的半截', () => {
    expect(streamText(run([delta(0, '半截'), delta(2, '回复'), delta(0, '重来')]))).toBe('重来');
  });

  it('断线补发的重叠部分不重复', () => {
    expect(streamText(run([delta(0, '一二三'), delta(1, '二三四'), delta(3, '四')]))).toBe('一二三四');
  });

  it('有缺口时不拼接，等快照补全', () => {
    expect(streamText(run([delta(0, '一'), delta(5, '六')]))).toBe('一');
  });

  it('没见过开头的 turn 不显示半截', () => {
    expect(run([delta(3, '四')]).stream).toBeNull();
  });
});

describe('chat.done', () => {
  const done: Action = { type: 'done', done: { turn_id: 't1', event_id: 'e2', text: '好', ok: true } };
  const reply = { event_id: 'e2', actor: 'yuan' as const, text: '好', device_seq: 2 };
  const snap = (messages: (typeof reply)[]) => ({ messages, notes: {}, pending: [], status: 'idle' as const });

  it('成功：说完的字留着，带着这一句的快照到了才换下来，重复done不追加或重排', () => {
    const completed = run([delta(0, '好'), done]);
    expect(streamText(completed)).toBe('好');
    expect(completed.messages).toEqual([]);
    const state = run([{ type: 'snapshot', snapshot: snap([reply]) }, done], completed);
    expect(state.stream).toBeNull();
    expect(state.messages.filter((message) => message.event_id === 'e2')).toHaveLength(1);
  });

  it('没带这一句的旧快照先到：字不消失', () => {
    const old = snap([{ ...reply, event_id: 'e1', actor: 'yuan', device_seq: 1 }]);
    expect(streamText(run([delta(0, '好'), done, { type: 'snapshot', snapshot: old }]))).toBe('好');
  });

  it.each<[string, Action]>([
    ['tail', { type: 'tail', after: 1, snapshot: snap([reply]) }],
    ['latest', { type: 'latest', snapshot: snap([reply]) }],
    ['window', { type: 'window', snapshot: snap([reply]) }],
    ['page', { type: 'page', dir: 'newer', edge: 1, snapshot: snap([reply]) }],
  ])('%s 带回这一句也换下来', (_, arrived) => {
    const state = run([{ type: 'latest', snapshot: snap([{ ...reply, event_id: 'e1', device_seq: 1 }]) }, delta(0, '好'), done, arrived]);
    expect(state.stream).toBeNull();
    expect(state.messages.filter(m => m.event_id === reply.event_id)).toHaveLength(1);
  });

  it('done 时这一句已在眼前：立刻收，不出现两份', () => {
    const state = run([delta(0, '好'), { type: 'snapshot', snapshot: snap([reply]) }, done]);
    expect(state.stream).toBeNull();
    expect(state.messages).toHaveLength(1);
  });

  it.each([
    ['静默', { event_id: null }],
    ['表情回应', { reaction_to: 'e1' }],
  ])('%s：没有要等的那句，立刻收', (_, extra) => {
    const state = run([delta(0, '好'), { type: 'done', done: { turn_id: 't1', event_id: 'e2', text: '好', ok: true, ...extra } }]);
    expect(state.stream).toBeNull();
  });

  it('说完等落盘时不算忙：停止钮和三个点都不出', () => {
    const view = (state: ChatState) => turnView({ state, conv: 'main', onMain: true, convView: null, agent: null, outbox: [] });
    const saying = run([delta(0, '好')]);
    expect(view(saying).working).toBe(true);
    expect(view(run([done], saying))).toMatchObject({ working: false, typing: false });
  });

  it('失败：显示文案，不当成回复', () => {
    const state = run([delta(0, '半'), { type: 'done', done: { turn_id: 't1', event_id: null, text: '暂时连不上模型', ok: false } }]);
    expect(state.stream).toBeNull();
    expect(state.messages).toEqual([]);
    expect(state.failureText).toBe('暂时连不上模型');
    expect(state.status).toBe('failed');
  });

  it('另一轮的 done 不清掉当前的流', () => {
    const state = run([delta(0, '当前', 't2'), { type: 'done', done: { turn_id: 't1', event_id: 'e', text: 'x', ok: true } }]);
    expect(streamText(state)).toBe('当前');
  });
});

describe('快照', () => {
  const user = { event_id: 'e1', actor: 'banz' as const, text: '你好' };

  const message = (seq: number) => ({ ...user, event_id: `e${seq}`, device_seq: seq });
  const snap = (seqs: number[], extra: object = {}) => ({ messages: seqs.map(message), notes: {}, pending: [], status: 'idle' as const, ...extra });

  it('往上翻一页：接在前面，按 device_seq 排，更早的标记跟着这一页走', () => {
    const state = run([
      { type: 'snapshot', snapshot: snap([6, 7], { older: true }) },
      { type: 'page', dir: 'older', edge: 6, snapshot: snap([4, 5, 6], { older: false }) },
    ]);
    expect(state.messages.map(m => m.device_seq)).toEqual([4, 5, 6, 7]);
    expect(state.older).toBe(false);
  });

  it('跳到某一句周围后不再贴着最新；翻到头才回到贴着最新', () => {
    const jumped = run([{ type: 'window', snapshot: snap([3, 4, 5], { older: true, newer: true }) }]);
    expect(jumped.live).toBe(false);
    expect(jumped.newer).toBe(true);
    const bottom = run([{ type: 'page', dir: 'newer', edge: 5, snapshot: snap([5, 6, 7], { newer: false }) }], jumped);
    expect(bottom.messages.map(m => m.device_seq)).toEqual([3, 4, 5, 6, 7]);
    expect(bottom.live).toBe(true);
  });

  it('不贴着最新时，新快照只更新状态，不换掉眼前的消息', () => {
    const jumped = run([{ type: 'window', snapshot: snap([3, 4], { newer: true }) }]);
    const state = run([{ type: 'snapshot', snapshot: snap([20, 21], { status: 'running', pending: ['e21'] }) }], jumped);
    expect(state.messages.map(m => m.device_seq)).toEqual([3, 4]);
    expect(state.status).toBe('running');
  });

  it('回到最新：整段换成最新那段', () => {
    const jumped = run([{ type: 'window', snapshot: snap([3, 4], { older: true, newer: true }) }]);
    const state = run([{ type: 'latest', snapshot: snap([20, 21], { older: true }) }], jumped);
    expect(state.messages.map(m => m.device_seq)).toEqual([20, 21]);
    expect(state.live).toBe(true);
    expect(state.newer).toBe(false);
  });

  it('贴着最新时，新快照保留已翻出来的更早消息；断线重连则整段换掉', () => {
    const scrolled = run([
      { type: 'snapshot', snapshot: snap([6, 7], { older: true }) },
      { type: 'page', dir: 'older', edge: 6, snapshot: snap([3, 4, 5], { older: true }) },
    ]);
    const next = run([{ type: 'snapshot', snapshot: snap([6, 7, 8], { older: true }) }], scrolled);
    expect(next.messages.map(m => m.device_seq)).toEqual([3, 4, 5, 6, 7, 8]);
    const again = run([{ type: 'snapshot', snapshot: snap([6, 7, 8], { older: true }), afterReconnect: true }], scrolled);
    expect(again.messages.map(m => m.device_seq)).toEqual([6, 7, 8]);
  });

  it('失败后的下一步建议随快照和 chat.done 带来，下一次发送清掉', () => {
    const fromSnapshot = run([{ type: 'snapshot', snapshot: snap([], { status: 'failed', failure_text: '连不上', failure_hint: '稍后再发一次' }) }]);
    expect(fromSnapshot.failureHint).toBe('稍后再发一次');
    const fromDone = run([{ type: 'done', done: { turn_id: 't1', event_id: null, text: '连不上', ok: false, hint: '检查网络' } }]);
    expect(fromDone.failureHint).toBe('检查网络');
    expect(run([{ type: 'sendStart', localId: 'l', text: 'x' }], fromDone).failureHint).toBeNull();
  });

  it('要跑的命令跟着失败一起来（快照和 chat.done），下一次发送清掉', () => {
    const fromSnapshot = run([{ type: 'snapshot', snapshot: snap([], { status: 'failed', failure_text: '没有 key', failure_hint: '查', failure_command: 'node yuan.mjs doctor' }) }]);
    expect(fromSnapshot.failureCommand).toBe('node yuan.mjs doctor');
    const fromDone = run([{ type: 'done', done: { turn_id: 't1', event_id: null, text: '没有 key', ok: false, hint: '查', command: 'node yuan.mjs doctor' } }]);
    expect(fromDone.failureCommand).toBe('node yuan.mjs doctor');
    expect(run([{ type: 'done', done: { turn_id: 't2', event_id: null, text: '连不上', ok: false, hint: '检查网络' } }], fromDone).failureCommand).toBeNull();
    expect(run([{ type: 'sendStart', localId: 'l', text: 'x' }], fromDone).failureCommand).toBeNull();
  });

  it('快照包含后，本地消息不重复显示', () => {
    const state = run([
      { type: 'sendStart', localId: 'l1', text: '你好' },
      { type: 'sendOk', localId: 'l1', eventId: 'e1' },
      { type: 'snapshot', snapshot: { notes: {}, messages: [user], pending: ['e1'], status: 'running' } },
    ]);
    expect(state.outbox).toEqual([]);
    expect(state.messages).toEqual([user]);
    expect(state.keyByEvent.e1).toBe('l1');
  });

  it('快照先于 POST 响应到达，也不重复', () => {
    const state = run([
      { type: 'sendStart', localId: 'l1', text: '你好' },
      { type: 'snapshot', snapshot: { notes: {}, messages: [user], pending: ['e1'], status: 'running' } },
      { type: 'sendOk', localId: 'l1', eventId: 'e1' },
    ]);
    expect(state.outbox).toEqual([]);
  });

  it('不含这条的旧快照不丢本地消息', () => {
    const state = run([
      { type: 'sendStart', localId: 'l1', text: '你好' },
      { type: 'sendOk', localId: 'l1', eventId: 'e1' },
      { type: 'snapshot', snapshot: { messages: [], notes: {}, pending: [], status: 'idle' } },
    ]);
    expect(state.outbox).toHaveLength(1);
  });

  it('重连后服务端已空闲：丢弃错过 done 的半截流', () => {
    const snapshot = { messages: [user], notes: {}, pending: [], status: 'idle' as const };
    expect(run([delta(0, '半'), { type: 'snapshot', snapshot, afterReconnect: true }]).stream).toBeNull();
    expect(run([delta(0, '半'), { type: 'snapshot', snapshot }]).stream).not.toBeNull();
  });

  it('重连后仍在生成：保留流，等 offset=0 重放', () => {
    const snapshot = { messages: [user], notes: {}, pending: ['e1'], status: 'running' as const };
    expect(streamText(run([delta(0, '半'), { type: 'snapshot', snapshot, afterReconnect: true }]))).toBe('半');
  });

  it('服务端报告的失败文案在刷新后保留', () => {
    const state = run([{ type: 'snapshot', snapshot: { messages: [], notes: {}, pending: ['e1'], status: 'failed', failure_text: '暂时连不上模型' } }]);
    expect(state.failureText).toBe('暂时连不上模型');
  });
});

describe('发送', () => {
  it('响应丢失标记为未确认，重发复用同一条', () => {
    const state = run([
      { type: 'sendStart', localId: 'l1', text: '你好' },
      { type: 'sendFail', localId: 'l1', state: 'unconfirmed' },
      { type: 'sendStart', localId: 'l1', text: '你好' },
    ]);
    expect(state.outbox).toEqual([{ localId: 'l1', text: '你好', state: 'sending' }]);
  });

  it('被拒收的消息可以撤掉', () => {
    const state = run([
      { type: 'sendStart', localId: 'l1', text: 'x' },
      { type: 'sendFail', localId: 'l1', state: 'rejected', reason: '太长了' },
      { type: 'discard', localId: 'l1' },
    ]);
    expect(state.outbox).toEqual([]);
  });
});

describe('没发成的消息排在哪', () => {
  const m = (seq: number) => ({ event_id: `e${seq}`, actor: 'banz' as const, text: 'x', device_seq: seq });
  const snap = (messages: ReturnType<typeof m>[], extra: object = {}) => ({ type: 'snapshot' as const, snapshot: { messages, notes: {}, pending: [], status: 'idle' as const, ...extra } });

  it('sendStart 记下发出时最后一条的 device_seq，带上文件夹', () => {
    const folders = [{ path: '/a/项目', label: '~/项目' }];
    const state = run([snap([m(3), m(5)]), { type: 'sendStart', localId: 'l1', text: 'x', folders }]);
    expect(state.outbox[0]).toMatchObject({ localId: 'l1', after: 5, folders });
  });
  it('眼前没有消息就没有锚点', () => {
    expect(run([{ type: 'sendStart', localId: 'l1', text: 'x' }]).outbox[0]).not.toHaveProperty('after');
  });
  it('有锚点：挂在锚点那条后面，后来的消息不把它顶到最底下', () => {
    const state = run([snap([m(1), m(2)]), { type: 'sendStart', localId: 'l1', text: 'x' }, snap([m(1), m(2), m(3), m(4)])]);
    const { at, tail } = placeOutbox(state.messages, state.outbox);
    expect([...at.keys()]).toEqual(['e2']);
    expect(at.get('e2')?.map(i => i.localId)).toEqual(['l1']);
    expect(tail).toEqual([]);
  });
  it('锚点那条不在眼前或没有锚点：排进末尾', () => {
    const outbox = [{ localId: 'a', text: '', state: 'unconfirmed' as const }, { localId: 'b', text: '', state: 'unconfirmed' as const, after: 1 }];
    const { at, tail } = placeOutbox([m(5), m(6)], outbox);
    expect(at.size).toBe(0);
    expect(tail.map(i => i.localId)).toEqual(['a', 'b']);
  });
  it('点重发（再 sendStart）会按现在眼前最后一条重记，挪到末尾', () => {
    const state = run([snap([m(1)]), { type: 'sendStart', localId: 'l1', text: 'x' }, { type: 'sendFail', localId: 'l1', state: 'unconfirmed' },
      snap([m(1), m(2), m(3)]), { type: 'sendStart', localId: 'l1', text: 'x' }]);
    expect(state.outbox).toHaveLength(1);
    expect(state.outbox[0]).toMatchObject({ state: 'sending', after: 3 });
  });
});

describe('响应丢了但其实落盘的消息', () => {
  const landed = (clientId: string, id = 'e9') => ({ type: 'snapshot' as const, snapshot: { messages: [{ event_id: id, actor: 'banz' as const, text: 'x', device_seq: 9, client_id: clientId }], notes: {}, pending: [], status: 'idle' as const } });

  it('快照里的 client_id 对上没确认的那条：清掉并登记 keyByEvent', () => {
    const state = run([{ type: 'sendStart', localId: 'l1', text: 'x' }, { type: 'sendFail', localId: 'l1', state: 'unconfirmed' }, landed('l1')]);
    expect(state.outbox).toEqual([]);
    expect(state.keyByEvent.e9).toBe('l1');
  });
  it('还在发送中的那条也一样', () => {
    const state = run([{ type: 'sendStart', localId: 'l1', text: 'x' }, landed('l1')]);
    expect(state.outbox).toEqual([]);
    expect(state.keyByEvent.e9).toBe('l1');
  });
  it('对不上的保留，也不登记', () => {
    const state = run([{ type: 'sendStart', localId: 'l1', text: 'x' }, { type: 'sendFail', localId: 'l1', state: 'unconfirmed' }, landed('别人的')]);
    expect(state.outbox.map(i => i.localId)).toEqual(['l1']);
    expect(state.keyByEvent).toEqual({});
  });
});

describe('一轮收尾（元在输入的依据）', () => {
  const done = (extra: object = {}, turn_id = 't1'): Action => ({ type: 'done', done: { turn_id, event_id: 'e2', text: '好', ok: true, ...extra } });
  const idle: Action = { type: 'snapshot', snapshot: { messages: [], notes: {}, pending: [], status: 'idle' } };

  it('没流过的回复：reply 为 true，等快照', () => expect(run([done()]).ended).toEqual({ turnId: 't1', reply: true, synced: false }));
  it('流过的回复：false', () => expect(run([delta(0, '好'), done()]).ended?.reply).toBe(false));
  it('另一轮在流，这一轮没流过：仍是 true', () => expect(run([delta(0, '别的', 't2'), done()]).ended?.reply).toBe(true));
  it('表情回应：false', () => expect(run([done({ reaction_to: 'e1' })]).ended?.reply).toBe(false));
  it('失败：false，且仍标失败', () => {
    const state = run([{ type: 'done', done: { turn_id: 't1', event_id: null, text: '连不上', ok: false } }]);
    expect(state.ended).toEqual({ turnId: 't1', reply: false, synced: false });
    expect(state.status).toBe('failed');
  });
  it('失败在模型上：记下能去模型页；配好后的快照来了就清掉', () => {
    const failed = run([{ type: 'done', done: { turn_id: 't1', event_id: null, text: '还没配置模型', ok: false, action: 'models' } }]);
    expect(failed.failureAction).toBe('models');
    expect(run([{ type: 'snapshot', snapshot: { messages: [], notes: {}, pending: [], status: 'failed', failure_text: '还没配置模型', failure_action: 'models' } }]).failureAction).toBe('models');
    expect(run([idle], failed).failureAction).toBeNull();
  });
  it('静默（ok 但没有回复）：false', () => expect(run([done({ event_id: null })]).ended?.reply).toBe(false));
  it('下一份快照把它标成 synced', () => expect(run([done(), idle]).ended).toEqual({ turnId: 't1', reply: true, synced: true }));
  it('还没收尾过：ended 是 null，快照后仍是', () => expect(run([idle]).ended).toBeNull());
});

describe('回复标注', () => {
  const unknown = { kind: 'unknown_ticket', ticket_ref: 'tkt-编造', text: '账本里没有这个单号' } as const;
  const receipt = { kind: 'dispatch_receipt', ticket_id: 'tkt-1', status_text: '工人已开工', ticket_status: 'running' } as const;

  it('快照带来标注，下一次快照整体替换', () => {
    const first = run([{ type: 'snapshot', snapshot: { messages: [], notes: { e1: [unknown] }, pending: [], status: 'idle' } }]);
    expect(first.notes).toEqual({ e1: [unknown] });
    expect(run([{ type: 'snapshot', snapshot: { messages: [], notes: {}, pending: [], status: 'idle' } }], first).notes).toEqual({});
  });

  it('132 单号核对只显示错误原因，原单号留在详情，标红', () => {
    expect(noteLine(unknown, [])).toEqual({ text: '账本里没有这个单号', bad: true });
  });

  it('派单回执：看板有最新任务时用最新状态，否则用快照里的', () => {
    expect(noteLine(receipt, [])).toEqual({ text: '任务 · 工人已开工', bad: false });
    const task = { id: 'tkt-1', title: '修改测试', wording: { recorded: '任务已记下', delivered: '工人已开工', confirmed: '已确认完成' } };
    expect(noteLine(receipt, [task])).toEqual({ text: '修改测试 · 已确认完成', bad: false });
    expect(noteLine(receipt, [{ id: 'tkt-2', title: '别的任务', wording: { recorded: '别的任务', delivered: null, confirmed: null } }])).toEqual({ text: '任务 · 工人已开工', bad: false });
  });
});
