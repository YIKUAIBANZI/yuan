// 行首的状态图标：停下的不画勾，交付了是空心勾，主人点过才是实心。
import { afterEach, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { PlanView, TaskView } from '@yuan/shared';
import { TaskLine } from '../src/chat-parts.tsx';
import { writePanelFold } from '../src/task-panel-state.ts';
import { TasksPane } from '../src/tasks-pane.tsx';
import { groupTasks, markOf, type Mark } from '../src/ui-state.ts';
import { fakeOps } from './fake-ops.ts';
import { waitingFor } from './pane-waiting.ts';

afterEach(() => vi.unstubAllGlobals());

const TICK = 'M6.3 10.4 8.9 13 13.9 7.4';
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const task = (id: string, over: Partial<TaskView> = {}): TaskView => ({ id, rev: 1, report_mode: 'phase', assignment_ids: ['a'], title: id, worker: 'codex', branch: null, baseline: null,
  status: 'running', ticket_status: 'running', outcome: null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], events: [],
  wording: { recorded: '', delivered: null, confirmed: null }, ...over });
const delivered: Partial<TaskView> = { status: 'completed', ticket_status: 'ended', outcome: 'done', ended_at: ago(0) };
const stopped: Partial<TaskView> = { status: 'stopped', ticket_status: 'ended', outcome: 'cancelled', controls: ['switch'], ended_at: ago(0) };

it.each<[string, Partial<TaskView>, boolean, Mark]>([
  ['在跑', {}, false, 'run'],
  ['跑着但卡住了', {}, true, 'stuck'],
  ['暂停了', { status: 'stopped', ticket_status: 'waiting_user', waiting_on: 'paused' }, false, 'paused'],
  ['等主人处理', { status: 'completed', ticket_status: 'waiting_user', waiting_on: 'blocked' }, false, 'wait'],
  ['做完还没点完成', delivered, false, 'review'],
  ['点过完成', { ...delivered, accepted_at: ago(0) }, false, 'ok'],
  ['失败', { status: 'failed', ticket_status: 'ended', outcome: 'failed' }, false, 'bad'],
  ['确认停止了', stopped, false, 'paused'],
  ['停过但主人点了完成', { ...stopped, accepted_at: ago(0) }, false, 'ok'],
])('%s：画对应的图标', (_, over, stuck, mark) => {
  expect(markOf(task('t', over), [], stuck)).toBe(mark);
});

const pane = (tab: 'today' | 'all', tasks: TaskView[], plans: PlanView[] = []) => {
  const grouped = groupTasks(tasks, []);
  return renderToStaticMarkup(createElement(TasksPane, { tab, grouped, waiting: waitingFor(grouped), plans, eventsOf: t => t.events, fresh: () => false, incomplete: false,
    taskConvs: [], suggestions: [], onTake: vi.fn(), onDrop: vi.fn(), onTask: vi.fn(), onPlan: vi.fn(), onItem: vi.fn(), onChannel: vi.fn(), onSkills: vi.fn(), onConv: vi.fn(),
    onConvDone: vi.fn(), onAnswer: vi.fn(), onWait: vi.fn(), onDone: vi.fn(), ops: fakeOps(), onStopPlan: vi.fn() }));
};
/** 一行里行首到标题那段：<li> 到 </li>。 */
const rowOf = (html: string, attr: string) => html.split('<li').find(part => part.includes(attr))?.split('</li>')[0] ?? '';
const openFolds = () => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v) });
  for (const key of ['groups.ended', 'groups.yesterday', 'settled.all.today', 'settled.all.yesterday', 'settled.all.earlier']) writePanelFold('unpaired', key, true);
};

it('今天页：停下的那行行首是暂停，没有勾', () => {
  const row = rowOf(pane('today', [task('停了', stopped)]), 'data-row-task="停了"');
  expect(row).toContain('data-mark="paused"');
  expect(row).not.toContain(TICK);
});

it('今天页：交付了的行首是能点的空心勾', () => {
  const row = rowOf(pane('today', [task('交付', delivered)]), 'data-row-task="交付"');
  expect(row).toMatch(/<button[^>]*class="row-mark row-check"[^>]*><svg class="mark mark-review"/);
});

it('收进「已完成」里展开：完成的是实心勾，停下的还是暂停', () => {
  openFolds();
  const html = pane('all', [
    task('完成', { ...delivered, accepted_at: ago(30), ended_at: ago(30) }),
    task('停了', { ...stopped, ended_at: ago(30) }),
  ]);
  expect(html.match(/data-fold="settled" aria-expanded="true"/g)).not.toBeNull();
  expect(rowOf(html, 'data-row-task="完成"')).toContain('data-mark="ok"');
  expect(rowOf(html, 'data-row-task="停了"')).toContain('data-mark="paused"');
});

it('主对话里停下的任务画暂停，不画勾', () => {
  const t = task('停了', stopped);
  const html = renderToStaticMarkup(createElement(TaskLine, { task: t, items: [], events: [], fresh: false, open: false, onOpen: vi.fn(), onSteer: vi.fn() }));
  expect(html).toContain('mark-paused');
  expect(html).not.toContain('mark-ok');
});

it('取消的清单行首是暂停，不是叉也不是勾', () => {
  openFolds();
  const plan: PlanView = { id: 'p', title: '取消的清单', status: 'stopped', stop_reason: 'cancelled', turn_id: 't', rev: 1, revisions: [], steps: [] };
  const row = rowOf(pane('all', [], [plan]), 'data-row-plan="p"');
  expect(row).toContain('data-mark="paused"');
  expect(row).not.toContain('data-mark="bad"');
  expect(row).not.toContain('data-mark="ok"');
});

/** 行首那颗可点图标的开标签；不是钮就是空串。 */
const restartIn = (row: string) => /<button[^>]*row-restart[^>]*>/.exec(row)?.[0] ?? '';
const rowFor = (over: Partial<TaskView>) => { openFolds(); return rowOf(pane('all', [task('行', over)]), 'data-row-task="行"'); };
const paused: Partial<TaskView> = { status: 'stopped', ticket_status: 'waiting_user', waiting_on: 'paused', controls: ['resume', 'switch', 'stop'] };
const failed: Partial<TaskView> = { status: 'failed', ticket_status: 'ended', outcome: 'failed', controls: ['switch'], ended_at: ago(0) };

it('已暂停：行首是「继续」钮，行尾已有同一颗，所以对读屏藏起来、Tab 不停', () => {
  const row = rowFor(paused);
  const lead = restartIn(row);
  expect(lead).toContain('data-mark="paused"');
  expect(lead).toContain('aria-label="继续"');
  expect(lead).toContain('aria-hidden="true"');
  expect(lead).toContain('tabindex="-1"');
  expect(lead).not.toContain('aria-haspopup');
  expect(row).toMatch(/<button[^>]*class="flow-btn"[^>]*aria-label="继续"/);
});

it.each<[string, Partial<TaskView>, string]>([
  ['确认停止了', stopped, 'paused'],
  ['失败了', failed, 'bad'],
])('%s：行首是「重新执行」钮，点开是名单，读屏能读到', (_, over, mark) => {
  const lead = restartIn(rowFor(over));
  expect(lead).toContain(`data-mark="${mark}"`);
  expect(lead).toContain('aria-label="重新执行"');
  expect(lead).toContain('aria-haspopup="menu"');
  expect(lead).toContain('aria-expanded="false"');
  expect(lead).not.toContain('aria-hidden');
  expect(lead).not.toContain('tabindex');
});

it('取消了的清单：行首是「继续」钮，读屏能读到', () => {
  openFolds();
  const plan: PlanView = { id: 'p', title: '取消的清单', status: 'stopped', stop_reason: 'cancelled', turn_id: 't', rev: 1, revisions: [], steps: [] };
  const lead = restartIn(rowOf(pane('all', [], [plan]), 'data-row-plan="p"'));
  expect(lead).toContain('aria-label="继续"');
  expect(lead).not.toContain('aria-hidden');
  expect(lead).not.toContain('aria-haspopup');
});

it.each<[string, Partial<TaskView>]>([
  ['停下的票已有人接手', { ...stopped, controls: [] }],
  ['bot 的活（行首是头像）', { ...paused, bot: { id: 'b', name: '小助', conv: 'c' } }],
  ['完成了', { ...delivered, accepted_at: ago(0), controls: ['switch'] }],
])('%s：行首不是钮', (_, over) => {
  const row = rowFor(over);
  expect(row).not.toBe('');
  expect(restartIn(row)).toBe('');
});
