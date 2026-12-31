import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PanelAction } from '../src/task-panel-actions.ts';
import type { ReactElement, EffectCallback } from 'react';
import { REPORT_MODE_LABELS, type InboxItem, type ReportMode, type TaskView } from '@yuan/shared';
const { fakeOps } = await import('./fake-ops.ts');
const hooks = vi.hoisted(() => ({ values: [] as unknown[], cursor: 0, effects: [] as EffectCallback[] }));
vi.mock('react', async original => ({ ...await original<typeof import('react')>(),
  useContext: () => null,
  useState: (initial: unknown) => {
    const i = hooks.cursor++;
    if (i >= hooks.values.length) hooks.values.push(typeof initial === 'function' ? initial() : initial);
    return [hooks.values[i], (v: unknown) => { hooks.values[i] = typeof v === 'function' ? (v as (p: unknown) => unknown)(hooks.values[i]) : v; }];
  },
  useRef: (current: unknown) => ({ current }), useCallback: (f: unknown) => f,
  useReducer: (_: unknown, initial: unknown) => [initial, vi.fn()],
  useEffect: (f: EffectCallback) => { hooks.effects.push(f); }, useLayoutEffect: () => {},
}));
type Element = ReactElement<{ children?: unknown; onClick?: () => unknown; onSubmit?: (e: { preventDefault: () => void }) => unknown; onChange?: (e: unknown) => unknown; value?: string; disabled?: boolean; 'aria-label'?: string }>;
function nodes(value: unknown): Element[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!value || typeof value !== 'object' || !('props' in value)) return [];
  const e = value as Element; return [e, ...nodes(e.props.children)];
}
function label(e: unknown): string { if (Array.isArray(e)) return e.map(label).join(''); if (e && typeof e === 'object' && 'props' in e) return label((e as Element).props.children); return typeof e === 'string' || typeof e === 'number' ? String(e) : ''; }
const json = (value: unknown) => new Response(JSON.stringify(value));
const read = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(async () => json({}));
beforeEach(() => { hooks.values = []; hooks.cursor = 0; hooks.effects = []; read.mockReset(); read.mockImplementation(async () => json({})); });
afterEach(() => vi.unstubAllGlobals());
it('核实未通过的卡只有一句标题，没有按钮；收下/不做了在任务页头上', async () => {
  const { InboxCard } = await import('../src/task-thread.tsx');
  const item: InboxItem = { id: 'i', kind: 'alert', ref_id: 't', body: {}, status: 'open', created_at: '', context: { task_title: '修改加法测试', worker: 'fake', worktree: null, branch: null }, recovery: { ticket_id: 't', actions: [
    { id: 'accept', label: '收下' }, { id: 'abandon', label: '放弃' },
  ] } };
  const tree = InboxCard({ item, read, changed: vi.fn() });
  expect(nodes(tree).filter(e => e.type === 'button')).toEqual([]);
  expect(label(nodes(tree).find(e => e.type === 'p'))).toMatch(/^修改加法测试/);
  expect(read).not.toHaveBeenCalled();
});
it.each([false, true])('128 未尝试的审批卡说明工人未尝试；批准钮只在 core 说可批准时出现（approvable=%s）', async approvable => {
  const { InboxCard } = await import('../src/task-thread.tsx');
  const item: InboxItem = { id: 'i', kind: 'approval', ref_id: 'a', body: {}, status: 'open', created_at: '', approvable, approval: {
    id: 'a', ticket_id: 't', action: 'worker_permission', status: 'pending', decided_at: null, detail: { action: 'push', attempted: false, latest_commit: 'abc1234' }
  } };
  const tree = InboxCard({ item, read, changed: vi.fn() });
  expect(label(tree)).toContain('工人尚未执行，正在等待批准');
  expect(label(tree)).toContain('请求推送');
  expect(nodes(tree).filter(e => e.type === 'button').map(label)).toEqual(approvable ? ['拒绝', '批准'] : ['拒绝']);
});
const uploadCard = (extra: Partial<InboxItem> = {}): InboxItem => ({ id: 'i', kind: 'approval', ref_id: 'a', body: {}, status: 'open', created_at: '', approvable: true, approval: {
  id: 'a', ticket_id: 't', action: 'worker_permission', status: 'pending', decided_at: null, detail: { action: 'external_tool', tool: 'browser.browser_file_upload', text: '往 www.kaggle.com 上传 /x/a.ipynb' }
}, ...extra });
it('已失效的审批卡写明原因，没有「批准」；点「知道了」收走', async () => {
  const { InboxCard } = await import('../src/task-thread.tsx');
  const changed = vi.fn();
  read.mockImplementation(async path => json(path === '/api/privileged/nonces' ? { nonce: 'n', action_digest: 'd' } : { ok: true }));
  const tree = InboxCard({ item: uploadCard({ approvable: false, expired: '任务已经结束' }), read, changed });
  expect(label(tree)).toContain('已失效：任务已经结束');
  const buttons = nodes(tree).filter(e => e.type === 'button');
  expect(buttons.map(label)).toEqual(['关闭']);
  await buttons[0]?.props.onClick?.();
  await vi.waitFor(() => expect(changed).toHaveBeenCalledOnce());
  expect(read.mock.calls.map(c => c[0])).toEqual(['/api/privileged/nonces', '/api/privileged/approvals/a/reject']);
});
it('点批准时已经失效：原因留在卡上、批准钮撤掉，不是点了没反应', async () => {
  const { InboxCard } = await import('../src/task-thread.tsx');
  const changed = vi.fn(); const props = { item: uploadCard(), read, changed };
  read.mockImplementation(async () => new Response(JSON.stringify({ code: 'card_not_actionable', error: '已失效：任务已经结束' }), { status: 409 }));
  const before = nodes(InboxCard(props)).filter(e => e.type === 'button');
  expect(before.map(label)).toEqual(['拒绝', '批准']);
  await before[1]?.props.onClick?.();
  hooks.cursor = 0;
  const after = InboxCard(props);
  expect(label(after)).toContain('已失效：任务已经结束');
  expect(changed).not.toHaveBeenCalled();
  const left = nodes(after).filter(e => e.type === 'button');
  expect(left.map(label)).toEqual(['关闭']);
  await left[0]?.props.onClick?.();
  expect(changed).toHaveBeenCalledOnce();
});
it.each([
  [[], ['等待']],
  [['other'], ['等待', '换给 other']],
  [['a', 'b'], ['等待', '换工人']],
])('额度卡显示原重置时间；候选 %j 时按钮为 %j', async (workers, expected) => {
  const { InboxCard } = await import('../src/task-thread.tsx');
  const item = { id: 'quota', kind: 'alert', ref_id: 't', body: { type: 'worker_quota', message: '工人额度用完，Nov 10 at 3am重置' }, status: 'open', created_at: '', quota: { workers } } as InboxItem;
  const tree = InboxCard({ item, read, changed: vi.fn() });
  expect(label(tree)).toContain('工人额度用完，Nov 10 at 3am重置');
  const buttons = nodes(tree).filter(e => e.type === 'button');
  expect(buttons.map(label)).toEqual(expected);
  // 多个候选才给下拉；一个候选直接写在按钮上。
  expect(nodes(tree).some(e => e.type === 'select')).toBe(workers.length > 1);
  await buttons[0]?.props.onClick?.();
  expect(read).toHaveBeenCalledWith('/api/inbox/quota/quota', expect.objectContaining({ method: 'POST', body: JSON.stringify({ choice: 'wait' }) }));
});
it('任务页 ⋯ 里的汇报方式：三个选项用共享值，当前的打勾，点了发给 core', async () => {
  const { TaskStrip } = await import('../src/task-thread.tsx');
  const { PanelMore } = await import('../src/task-panel.tsx');
  const task: TaskView = { id: 't', rev: 1, report_mode: 'all_done', title: 'task', assignment_ids: [], worker: 'fake', branch: null, baseline: null, status: 'running', ticket_status: 'running', outcome: null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], events: [], wording: { recorded: '', delivered: null, confirmed: null } };
  const tree = TaskStrip({ task, events: [], read, changed: vi.fn(), ops: fakeOps() });
  const actions = (nodes(tree).find(e => e.type === PanelMore)?.props as { actions: PanelAction[] }).actions;
  const report = actions.find(a => a.label === '汇报方式');
  const choices = await report?.more?.() ?? [];
  expect(choices.map(c => [c.id, c.checked])).toEqual([['phase', false], ['mute', false], ['all_done', true]]);
  expect(choices.map(c => c.label)).toEqual(choices.map(c => REPORT_MODE_LABELS[c.id as ReportMode]));
  await choices[1]?.run();
  expect(read).toHaveBeenCalledWith('/api/tasks/t/report-mode', expect.objectContaining({ body: JSON.stringify({ report_mode: 'mute' }) }));
});
function visibleLabel(value: unknown): string {
  if (Array.isArray(value)) return value.map(visibleLabel).join('');
  if (!value || typeof value !== 'object' || !('props' in value)) return typeof value === 'string' ? value : '';
  return visibleLabel((value as Element).props.children);
}
it.each(['approval', 'alert', 'question', 'quota'] as const)('132 %s 卡首行任务名，卡面上没有票号、worktree 和 JSON', async kind => {
  const { InboxCard } = await import('../src/task-thread.tsx');
  const ticket = 'tkt-test-private'; const path = `/tmp/worktrees/${ticket}`;
  const item: InboxItem = { id: 'i', kind: kind === 'quota' ? 'alert' : kind, ref_id: ticket,
    body: { ticket_id: ticket, worktree: path, evidence: { new_commit: 'pass' }, question: '保留旧 API 吗？' }, status: 'open', created_at: '',
    context: { task_title: '修改加法测试', worker: 'fake', worktree: path, branch: 'yuan/test-add' },
    ...(kind === 'quota' && { quota: { workers: [] } }),
    ...(kind === 'approval' && { approval: { id: 'a', ticket_id: ticket, action: 'worker_permission', status: 'pending', decided_at: null, detail: { action: 'push', attempted: false, request: { toolCall: { rawInput: { command: `git -C ${path} push` } } } } } }),
  };
  const tree = InboxCard({ item, read, changed: vi.fn() });
  expect(label(nodes(tree).find(e => e.type === 'p'))).toMatch(kind === 'approval' ? /^请求推送/ : kind === 'question' ? /^保留旧 API/ : /^修改加法测试/); // 提问卡首行就是问题本身
  const visible = visibleLabel(tree);
  expect(visible).not.toContain('tkt-'); expect(visible).not.toContain(path); expect(visible).not.toContain('new_commit');
});
it('132 任务卡首行任务名，卡面上没有票号', async () => {
  const { TaskStrip } = await import('../src/task-thread.tsx');
  const task: TaskView = { id: 'tkt-private', rev: 1, report_mode: 'phase', title: '修改加法测试', assignment_ids: [], worker: 'fake', branch: 'yuan/test-add', baseline: 'a'.repeat(40), status: 'running', ticket_status: 'running', outcome: null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], events: [], wording: { recorded: '任务已记下', delivered: null, confirmed: null } };
  const events = [{ id: 1, assignment_id: 'a', kind: 'tool_call', payload: JSON.stringify({ title: `git -C /tmp/worktrees/${task.id} status` }), at: '' }];
  const tree = TaskStrip({ task, events, read, changed: vi.fn(), ops: fakeOps() });
  expect(label(nodes(tree).find(e => e.type === 'h2'))).toMatch(/^修改加法测试/);
  expect(visibleLabel(tree)).not.toContain('tkt-');
});
it.each([
  ['任务分发失败，已尝试 5 次', '任务分发失败，已尝试 5 次'],
  [[{ name: 'refs/heads/main', before: 'a', after: 'b' }], '任务期间仓库里改动了 main 分支，查不出是谁动的'],
])('132 告警正文留在卡面：%s', async (body, expected) => {
  const { InboxCard } = await import('../src/task-thread.tsx');
  const item: InboxItem = { id: 'i', kind: 'alert', ref_id: 'tkt-x', body, status: 'open', created_at: '', context: { task_title: '修改加法测试', worker: 'fake', worktree: null, branch: null } };
  const visible = visibleLabel(InboxCard({ item, read, changed: vi.fn() }));
  expect(visible).toContain(expected); expect(visible).not.toContain('refs/');
});

/** 输入框上方那张卡，连它自己记的开合。 */
async function waitingCard() {
  const { useWaitingCards, WaitingCard } = await import('../src/waiting-card.tsx');
  return (items: InboxItem[], listed = false, total = items.length) => WaitingCard({ cards: useWaitingCards(items, listed), total, read, changed: vi.fn(), onMore: vi.fn() });
}
it('WaitingCard 支持切换下一件与暂时收起，避免单张卡队头阻塞；已结束票只剩旧恢复卡不回退待你确认', async () => {
  const card = await waitingCard();
  const { groupOf } = await import('../src/ui-state.ts');
  const a: InboxItem = { id: 'c1', kind: 'alert', ref_id: 't1', body: {}, status: 'open', created_at: '', context: { task_title: '任务一', worker: null, worktree: null, branch: null }, recovery: { ticket_id: 't1', actions: [] } };
  const b: InboxItem = { id: 'c2', kind: 'question', ref_id: 't2', body: { question: '要继续吗？' }, status: 'open', created_at: '', context: { task_title: '任务二', worker: null, worktree: null, branch: null } };

  // 已结束票只剩恢复卡时归 ended，不再被拖回 pending
  const endedTask = { id: 't1', status: 'failed', ticket_status: 'ended', outcome: 'failed' } as TaskView;
  expect(groupOf(endedTask, [a])).toBe('ended');

  // WaitingCard 两张卡时显示「下一件 1/2」和「暂时收起」
  const tree = card([a, b]);
  const btns = nodes(tree).filter(e => e.type === 'button');
  expect(btns.some(e => label(e) === '下一件')).toBe(true);
  expect(btns.some(e => e.props['aria-label'] === '暂时收起')).toBe(true);
});

it('输入框上方按右栏的数说还有几件；右栏正列着时只留第一件，不数也不给下一件', async () => {
  const card = await waitingCard();
  const { byUrgency } = await import('../src/waiting.ts');
  const item = (id: string, kind: InboxItem['kind'], at: string): InboxItem => ({ id, kind, ref_id: null, body: { text: id, question: id }, status: 'open', created_at: at });
  const items = byUrgency([item('提醒', 'alert', '1'), item('问', 'question', '2'), item('批', 'approval', '4'), item('批早', 'approval', '3')]);
  expect(items.map(i => i.id)).toEqual(['批早', '批', '问', '提醒']);
  const words = (listed: boolean) => { hooks.values = []; hooks.cursor = 0; return nodes(card(items, listed, 7)).filter(e => e.type === 'button').map(label); };
  expect(words(false)).toEqual(expect.arrayContaining(['下一件', '还有 6 件']));
  expect(words(true).filter(w => /下一件|还有/.test(w))).toEqual([]);
});

it('等你卡暂时收起：刷新重建仍收着；同 id 内容更新重新出现',async () => {
  const card=await waitingCard();const data=new Map<string,string>();
  vi.stubGlobal('localStorage',{getItem:(k:string)=>data.get(k)??null,setItem:(k:string,v:string)=>data.set(k,v)});
  try {
    const item:InboxItem={id:'fold-test',kind:'alert',ref_id:null,body:{title:'旧内容'},status:'open',created_at:'2026-12-13'};
    const render=(next=item)=>{hooks.cursor=0;return card([next]);};
    const dismiss=nodes(render()).find(e=>e.props['aria-label']==='暂时收起');await dismiss?.props.onClick?.();
    hooks.values=[];expect(label(render())).toContain('还有 1 件待处理');
    hooks.values=[];expect(nodes(render({...item,body:{title:'新内容'}})).some(e=>e.props['aria-label']==='暂时收起')).toBe(true);
  } finally { vi.unstubAllGlobals(); }
});
