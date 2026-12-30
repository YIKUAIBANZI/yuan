// Mac 应用的系统通知和角标：该说哪几件、说过的不再说、数的是哪些。
import { expect, it } from 'vitest';
import type { ConversationView, InboxItem, PanelItem, PlanView, TaskView } from '@yuan/shared';
import { findNotices, settle, type Told } from '../src/notices.ts';
import { groupTasks } from '../src/ui-state.ts';
import { waitingOf } from '../src/waiting.ts';

const task = (id: string, over: Partial<TaskView> = {}): TaskView => ({ id, rev: 1, report_mode: 'phase', assignment_ids: [`${id}-1`], title: `任务${id}`, worker: 'codex', branch: null, baseline: null,
  status: 'running', ticket_status: 'running', outcome: null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], events: [],
  wording: { recorded: '任务已记下', delivered: null, confirmed: null }, ...over });
const done = (id: string, over: Partial<TaskView> = {}) => task(id, { status: 'completed', ticket_status: 'ended', outcome: 'done', ...over });
const item = (id: string, over: Partial<InboxItem> = {}): InboxItem => ({ id, kind: 'question', ref_id: null, body: {}, status: 'open', created_at: '', ...over });
const of = (ticket: string) => ({ ticket_id: ticket, task_title: `任务${ticket}`, worker: 'codex', worktree: null, branch: null });
const conv = (id: string, status: ConversationView['status']) => ({ id, kind: 'side', task: true, title: `事${id}`, status, last: { text: '订好了', at: '' } }) as unknown as ConversationView;
const plan = (status: PlanView['status']): PlanView => ({ id: 'p', turn_id: 't', title: '搬家', status, stop_reason: null, rev: 1, revisions: [], steps: ['a', 'b'].map(key => ({ key, title: key, expect: '', worker: null, model: null, effort: null, after: [], status: 'passed', ticket_id: null, redo_of: null, note: null })) });

const DAY = 86400_000;
type World = { tasks?: TaskView[]; inbox?: InboxItem[]; plans?: PlanView[]; convs?: ConversationView[] };
/** 看板先后见到这几个样子，每一次各该说什么。 */
function saw(...worlds: World[]) {
  let told: Told | null = null; let at = DAY;
  return worlds.map(({ tasks = [], inbox = [], plans = [], convs = [] }) => {
    const step = settle(told, findNotices({ grouped: groupTasks(tasks, inbox), plans, taskConvs: convs }), at += DAY);
    told = step.told;
    return step.due.map(n => `${n.title}｜${n.body}｜${n.open.kind}:${n.open.id}`);
  });
}

it('要你答、要你批、要你回话：各说一次，点了落到那件事', () => {
  const ask = item('q', { context: of('1'), body: { question: '用哪个颜色？' } });
  const approval = item('a', { kind: 'approval', context: of('2'), body: { text: '推送到 main' } });
  const wait = item('w', { kind: 'wait', wait: { id: 'wait-1', title: '云南行程', missing: '几个人', asked_at: '', due: null, event_id: 'e', ask_event_id: null } });
  const tasks = [task('1'), task('2')];
  expect(saw({ tasks }, { tasks, inbox: [ask, approval, wait] }, { tasks, inbox: [ask, approval, wait] })).toEqual([[], [
    '云南行程｜待回复 · 几个人｜wait:wait-1',
    '任务1｜待回答 · codex 问：用哪个颜色？｜task:1',
    '任务2｜待批准 · codex 要做超范围的操作：推送到 main｜task:2',
  ], []]);
});

it('做完了、没做成、清单走完、交给元的事办完：看着它跑过才说，说一次', () => {
  expect(saw(
    { tasks: [task('1'), task('2')], plans: [plan('active')], convs: [conv('c', 'running')] },
    { tasks: [done('1'), done('2', { outcome: 'failed', status: 'failed' })], plans: [plan('done')], convs: [conv('c', 'idle')] },
    { tasks: [done('1'), done('2', { outcome: 'failed', status: 'failed' })], plans: [plan('done')], convs: [conv('c', 'idle')] },
  )).toEqual([[], ['任务1｜已交付｜task:1', '任务2｜任务失败｜task:2', '搬家｜已交付 · 2/2 步｜plan:p', '事c｜待查看 · 订好了｜conv:c'], []]);
});

it('卡住：说一次，后来又多一张卡不重说；重做一趟又卡住再说', () => {
  const stuck = (id: string, over: Partial<TaskView> = {}) => task(id, { status: 'failed', ticket_status: 'waiting_user', waiting_on: 'blocked', ...over });
  const card = item('x', { kind: 'alert', context: of('1'), body: '网络断了' });
  expect(saw({ tasks: [task('1')] }, { tasks: [stuck('1')] }, { tasks: [stuck('1')], inbox: [card] }, { tasks: [task('1', { assignment_ids: ['1-1', '1-2'] })] }, { tasks: [stuck('1', { assignment_ids: ['1-1', '1-2'] })] }).map(d => d.length)).toEqual([0, 1, 0, 0, 1]);
});

it('头一回打开只记不说；没跑着见过的旧任务翻出来也不说；自己取消的、清单里的一步不说；元在替你看的不说', () => {
  expect(saw({ tasks: [done('旧')], inbox: [item('q')] }, { tasks: [done('旧'), done('更旧')], inbox: [item('q')] })).toEqual([[], []]);
  expect(saw(
    { tasks: [task('1'), task('2'), task('3')] },
    { tasks: [done('1', { status: 'stopped', outcome: 'cancelled' }), done('2', { plan: { id: 'p', key: 'a', held: true } }), task('3', { ticket_status: 'waiting_user', status: 'completed', waiting_on: 'delegating' })] },
  )).toEqual([[], []]);
});

it('角标数的和右栏「待处理」一样：置顶的照算、收起的不算，掉线的渠道和技能提案算', () => {
  const ask = (id: string) => item(`i${id}`, { context: of(id) });
  const grouped = groupTasks([task('1'), task('2'), task('3'), done('4')], [ask('1'), ask('2'), item('散')]);
  const data = { grouped, taskConvs: [conv('c', 'idle'), conv('d', 'running')], channels: [{ id: 'telegram' as const, label: 'Telegram', state: 'disconnected' as const, owner: null }], skills: 3 };
  const count = (items: PanelItem[]) => waitingOf(data, items).list.length;
  expect(count([])).toBe(6);
  expect(count([{ kind: 'task', id: '1', pinned: true }, { kind: 'conversation', id: 'c', dismissed_at: 'x' }] as unknown as PanelItem[])).toBe(5);
});
