import { expect, it } from 'vitest';
import type { BrainResponse, BrainView, InboxItem, TaskView, WorkerEvent } from '@yuan/shared';
import { applyColor, applyTheme, awaitingDone, convHeadStatus, elapsed, floatState, floatView, frontBrain, groupOf, groupTasks, latestLine, markSegments, progressOf, readColor, readTheme, statusOf, steerLabel, ticketOf, timeDivider, writeColor, writeTheme } from '../src/ui-state.ts';

const task = (over: Partial<TaskView> = {}): TaskView => ({ id: 't', rev: 1, report_mode: 'phase', assignment_ids: ['a'], title: '导出 PDF', worker: 'fake', branch: null, baseline: null,
  status: 'running', ticket_status: 'running', outcome: null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], events: [],
  wording: { recorded: '任务已记下', delivered: null, confirmed: null }, ...over });
const item = (over: Partial<InboxItem> = {}): InboxItem => ({ id: 'i', kind: 'approval', ref_id: null, body: {}, status: 'open', created_at: '', ...over });
const approval = (ticket: string) => item({ approval: { id: 'ap', ticket_id: ticket, action: 'worker_permission', status: 'pending', decided_at: null, detail: {} } });
const ended = (over: Partial<TaskView>) => task({ status: 'completed', ticket_status: 'ended', ...over });

it('ticketOf：审批、上下文、恢复卡任取其一，都没有是全局卡', () => {
  expect(ticketOf(approval('t1'))).toBe('t1');
  expect(ticketOf(item({ context: { ticket_id: 't2', task_title: 'x', worker: null, worktree: null, branch: null } }))).toBe('t2');
  expect(ticketOf(item({ recovery: { ticket_id: 't3', actions: [] } }))).toBe('t3');
  expect(ticketOf(item())).toBeNull();
});

it.each([
  ['运行中', task(), [], 'running'],
  ['排队', task({ status: 'queued', ticket_status: 'open' }), [], 'running'],
  ['停止中', task({ status: 'stop_requested' }), [], 'running'],
  ['在跑但有卡', task(), [approval('t')], 'pending'],
  ['没结束工人也没在跑', task({ status: 'completed', ticket_status: 'waiting_user' }), [], 'pending'],
  ['做完了未标完成', ended({ outcome: 'done' }), [], 'ended'],
  ['工人结束未标完成', ended({ outcome: 'end' }), [], 'ended'],
  ['已完成', ended({ outcome: 'done', accepted_at: '2026-11-08' }), [], 'ended'],
  ['丢了分支', ended({ outcome: 'end', branch_discarded_at: '2026-11-08' }), [], 'ended'],
  ['失败', ended({ status: 'failed', outcome: 'failed' }), [], 'ended'],
  ['取消', ended({ status: 'stopped', outcome: 'cancelled' }), [], 'ended'],
  ['被后一单用到', ended({ outcome: 'done', used_by: 'tkt-b' }), [], 'ended'],
] as const)('三组口径（第 204 条）：%s', (_name, t, items, group) => {
  expect(groupOf(t, items as readonly InboxItem[])).toBe(group);
});

it('groupTasks：待处理项挂到所属任务，全局卡和找不到任务的卡放 loose，已处理的不算', () => {
  const g = groupTasks([task({ id: 'a' }), ended({ id: 'b', outcome: 'done' }), ended({ id: 'c', outcome: 'done', accepted_at: 'x' })],
    [approval('a'), item({ id: 'g' }), approval('missing'), item({ id: 'r', status: 'resolved' }), item({ id: 'ch', kind: 'alert', ref_id: 'channel:telegram' })]);
  expect(g.running).toEqual([]); expect(g.pending.map(t => t.id)).toEqual(['a']); expect(g.ended.map(t => t.id)).toEqual(['b', 'c']);
  expect(g.loose.map(i => i.id)).toEqual(['g', 'i']); expect(g.itemsOf('a')).toHaveLength(1); expect(g.itemsOf('b')).toEqual([]);
});

it('状态词全是中文，停止只按账本措辞，没确认不说已停止', () => {
  expect(statusOf(task(), []).text).toBe('运行中');
  expect(statusOf(task({ status: 'stop_requested', wording: { recorded: '停止请求已记录', delivered: null, confirmed: null } }), []).text).toBe('停止请求已记录');
  expect(statusOf(task({ status: 'stop_requested', wording: { recorded: '停止请求已记录', delivered: '已送达工人', confirmed: null } }), []).text).toBe('已送达工人');
  expect(statusOf(ended({ status: 'stopped', outcome: 'cancelled', wording: { recorded: '停止请求已记录', delivered: null, confirmed: '已确认停止' } }), []).text).toBe('已确认停止');
  expect(statusOf(task(), [approval('t')]).text).toBe('待批准');
  expect(statusOf(task(), [item({ kind: 'question' })]).text).toBe('待回答');
  expect(statusOf(ended({ outcome: 'done' }), []).text).toBe('已交付');
  expect(statusOf(ended({ outcome: 'done', accepted_at: 'x' }), []).text).toBe('已完成');
  expect(statusOf(ended({ status: 'failed', outcome: 'failed' }), [])).toMatchObject({ text: '任务失败', tone: 'bad' });
  for (const t of [task(), ended({ outcome: 'end' }), ended({ outcome: 'cancelled', status: 'stopped' })]) expect(statusOf(t, []).text).not.toMatch(/[A-Za-z]/);
});

it('latestLine 取最后一条进展，跳过思考；没有时为 null', () => {
  const e = (id: number, kind: string, title = `步骤${id}`): WorkerEvent => ({ id, assignment_id: 'a', kind, payload: JSON.stringify({ title }), at: '' });
  expect(latestLine([e(1, 'tool_call'), e(2, 'thought')])).toBe('步骤1');
  expect(latestLine([e(1, 'thought')])).toBeNull();
});

it('elapsed：m:ss / h:mm:ss；无效时间不猜', () => {
  expect(elapsed('2026-11-08T00:00:00Z', '2026-11-08T00:06:12Z')).toBe('6:12');
  expect(elapsed('2026-11-08T00:00:00Z', Date.parse('2026-11-08T01:02:03Z'))).toBe('1:02:03');
  expect(elapsed(null, '2026-11-08T00:00:00Z')).toBeNull();
  expect(elapsed('bad', '2026-11-08T00:00:00Z')).toBeNull();
  expect(elapsed('2026-11-08T00:10:00Z', '2026-11-08T00:00:00Z')).toBeNull();
});

it('浮窗按优先级：需要你 > 执行 > 思考 > 空闲；「需要你」只听待处理清单', () => {
  const running = [task()]; const idle = [ended({ outcome: 'done' })];
  expect(floatView('待批准', null, floatState({ tasks: running, thinking: true }), 0).state).toBe('need');
  expect(floatState({ tasks: running, thinking: true })).toBe('work');
  expect(floatState({ tasks: idle, thinking: true })).toBe('think');
  expect(floatState({ tasks: idle, thinking: false })).toBe('idle');
  // 工人停了但票没结束（等卡片）不算执行。
  expect(floatState({ tasks: [task({ status: 'completed', ticket_status: 'waiting_user' })], thinking: false })).toBe('idle');
});

it('主题：跟随系统时不写 data-theme；存取失败当跟随系统', () => {
  const map = new Map<string, string>();
  const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { map.set(k, v); }, removeItem: (k: string) => { map.delete(k); } };
  writeTheme('dark', storage); expect(readTheme(storage)).toBe('dark');
  writeTheme('system', storage); expect(readTheme(storage)).toBe('system');
  expect(readTheme({ getItem: () => { throw new Error('blocked'); } })).toBe('system');
  const root = { dataset: {} as DOMStringMap };
  applyTheme('light', root); expect(root.dataset.theme).toBe('light');
  applyTheme('system', root); expect(root.dataset.theme).toBeUndefined();
});

it('颜色：默认淡紫不存键、不写 data-color；垃圾值和存取失败当淡紫', () => {
  const map = new Map<string, string>();
  const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { map.set(k, v); }, removeItem: (k: string) => { map.delete(k); } };
  expect(readColor(storage)).toBe('lilac');
  for (const color of ['mono', 'blue', 'cyan', 'pink'] as const) {
    writeColor(color, storage);
    expect(map.get('yuan.color')).toBe(color);
    expect(readColor(storage)).toBe(color);
  }
  writeColor('lilac', storage); expect(map.has('yuan.color')).toBe(false);
  map.set('yuan.color', 'rainbow'); expect(readColor(storage)).toBe('lilac');
  const blocked = () => { throw new Error('blocked'); };
  expect(readColor({ getItem: blocked })).toBe('lilac');
  expect(() => writeColor('blue', { setItem: blocked, removeItem: blocked })).not.toThrow();
  const root = { dataset: {} as DOMStringMap };
  applyColor('mono', root); expect(root.dataset.color).toBe('mono');
  applyColor('lilac', root); expect('color' in root.dataset).toBe(false);
});

it('排队/启动中说账本里已发生的那步；额度用完说账本原话', () => {
  expect(statusOf(task({ status: 'queued', ticket_status: 'open' }), []).text).toBe('任务已记下');
  expect(statusOf(task({ status: 'starting', wording: { recorded: '任务已记下', delivered: '已交给 Claude Code', confirmed: null } }), []).text).toBe('已交给 Claude Code');
  const quota = task({ status: 'completed', ticket_status: 'waiting_user', worker_quota: { raw: 'r', reset_text: null, message: 'm' }, wording: { recorded: '任务已记下', delivered: null, confirmed: '工人额度用完' } });
  expect(statusOf(quota, [item({ kind: 'alert' })]).text).toBe('工人额度用完');
});

it('steerLabel：没采纳前"这一步写完接上"，采纳后"已采纳"，被拦用账本措辞', () => {
  for (const status of ['recorded', 'cancelling', 'delivered'] as const) expect(steerLabel({ status, wording: 'x' })).toBe('这一步写完接上');
  expect(steerLabel({ status: 'adopted', wording: 'x' })).toBe('已采纳');
  expect(steerLabel({ status: 'blocked', wording: '这句要发布，已拦下' })).toBe('这句要发布，已拦下');
});

it('timeDivider：第一条和隔 30 分钟以上才显示；读不出不显示', () => {
  const now = new Date(2026, 10, 8, 21, 0);
  const at = (h: number, m: number) => new Date(2026, 10, 8, h, m).toISOString();
  expect(timeDivider(undefined, at(20, 4), now)).toBe('今天 20:04');
  expect(timeDivider(at(20, 4), at(20, 20), now)).toBeNull();
  expect(timeDivider(at(20, 4), at(20, 40), now)).toBe('今天 20:40');
  expect(timeDivider(undefined, undefined, now)).toBeNull();
});

it('timeDivider：跨了零点要出新日期，同一天的 30 分钟规则不变', () => {
  const now = new Date(2026, 10, 9, 8, 0);
  const at = (d: number, h: number, m: number) => new Date(2026, 10, d, h, m).toISOString();
  expect(timeDivider(at(8, 23, 55), at(9, 0, 5), now)).toBe('今天 00:05');
  expect(timeDivider(at(9, 7, 10), at(9, 7, 20), now)).toBeNull();
  expect(timeDivider(at(9, 7, 10), at(9, 7, 50), now)).toBe('今天 07:50');
});

it('markSegments：按出现位置切片，找不到的不加，同位置取长的', () => {
  expect(markSegments('导出 PDF，放在设置页右上角', ['设置页右上角', '不存在'])).toEqual([{ text: '导出 PDF，放在', mark: false }, { text: '设置页右上角', mark: true }]);
  expect(markSegments('ab', ['a', 'ab'])).toEqual([{ text: 'ab', mark: true }]);
  expect(markSegments('无标记', [])).toEqual([{ text: '无标记', mark: false }]);
});

it('被后一单用到的票：状态词「并入下一步」；已完成和丢分支优先', () => {
  expect(statusOf(ended({ outcome: 'done', used_by: 'tkt-b' }), [])).toMatchObject({ text: '并入下一步', tone: 'done' });
  expect(statusOf(ended({ outcome: 'done', used_by: 'tkt-b', accepted_at: 'x' }), []).text).toBe('已完成');
  expect(groupOf(ended({ outcome: 'done', used_by: 'tkt-b', accepted_at: 'x' }), [])).toBe('ended');
});

it('旁聊、直连对话的对话头小字：在做的那句优先，闲着说 idle 那句，没跑完用警示色', () => {
  expect(convHeadStatus({ status: 'running', doing: '在改 README' }, '旁聊')).toEqual({ icon: 'wrench', text: '在改 README' });
  expect(convHeadStatus({ status: 'idle', doing: null }, 'Codex · yuan')).toEqual({ icon: 'dot', text: 'Codex · yuan' });
  expect(convHeadStatus({ status: 'failed', doing: null }, '旁聊')).toEqual({ icon: 'cross', text: '旁聊', tone: 'warn' });
});

it('awaitingDone：只有工人做完、没标完成、没丢分支、没被后一步用到的票才等你标完成', () => {
  expect(awaitingDone(ended({ outcome: 'done' }))).toBe(true);
  expect(awaitingDone(ended({ outcome: 'end' }))).toBe(true);
  expect(awaitingDone(ended({ outcome: 'done', accepted_at: 'x' }))).toBe(false);
  expect(awaitingDone(ended({ outcome: 'done', branch_discarded_at: 'x' }))).toBe(false);
  expect(awaitingDone(ended({ outcome: 'done', used_by: 'tkt-b' }))).toBe(false);
  expect(awaitingDone(ended({ status: 'failed', outcome: 'failed' }))).toBe(false);
  expect(awaitingDone(task())).toBe(false);
});

it('progressOf：有清单按完成项算，没清单是 null，核实中至少九成', () => {
  expect(progressOf(task())).toBeNull();
  expect(progressOf(task({ progress: { done: 1, total: 4 } }))).toBe(0.25);
  expect(progressOf(task({ progress: { done: 0, total: 0 } }))).toBeNull();
  expect(progressOf(task({ activity: { doing: 'verify' } as TaskView['activity'] }))).toBe(0.9);
  expect(progressOf(task({ progress: { done: 4, total: 4 }, activity: { doing: 'verify' } as TaskView['activity'] }))).toBe(1);
});

it('等哪一家：平时写「等 X」，换过去的写「换到 X」', async () => {
  const { askingStatus } = await import('../src/ui-state.ts');
  expect(askingStatus({ label: 'Claude', switched: false }).text).toBe('等 Claude');
  expect(askingStatus({ label: 'DeepSeek', switched: true }).text).toBe('换到 DeepSeek');
});

it('这会儿看哪家大脑：先后里第一家用得了的，都用不了还是打头那家', () => {
  const brain = (id: string, p: Partial<BrainView> = {}) => ({ id, ...p }) as BrainView;
  const front = (chain: string[], brains: BrainView[]) => frontBrain({ chain, brains } as BrainResponse)?.id;
  expect(front(['claude', 'codex'], [brain('codex'), brain('claude')])).toBe('claude');
  for (const bad of [{ down: {} }, { unavailable: {} }, { off: true }] as Partial<BrainView>[]) {
    expect(front(['claude', 'codex'], [brain('claude', bad), brain('codex')])).toBe('codex');
  }
  expect(front(['claude', 'codex'], [brain('codex', { off: true }), brain('claude', { off: true })])).toBe('claude');
  expect(front([], [brain('claude')])).toBeUndefined();
});
