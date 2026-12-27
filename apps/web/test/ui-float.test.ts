import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AgentStatus, Look, PlanView, TaskView, WorkerEvent } from '@yuan/shared';
import { writingNow } from '../src/task-state.ts';
import { LooksContext } from '../src/look.tsx';
import { avatarState, convHeadStatus, convMood, floatView, mainHeadStatus, planFinished, taskFinished, type AvatarState } from '../src/ui-state.ts';
import { YuanAvatar } from '../src/yuan-avatar.tsx';

// 元的头像：减少动效的全站契约、floatView 取舍、头像的样子怎么推、头像的渲染契约。
const base = readFileSync(new URL('../src/styles/base.css', import.meta.url), 'utf8');

it('减少动效时全站动画压到一帧，换色的 transition 也不再渐变', () => {
  const at = base.indexOf('@media (prefers-reduced-motion: reduce)'); expect(at).toBeGreaterThanOrEqual(0);
  const block = base.slice(at);
  expect(block).toMatch(/animation-duration:\s*1ms !important/);
  expect(block).toMatch(/animation-iteration-count:\s*1 !important/);
});

it('状态词：需要你 > 这一轮在做的 > 后台任务 > 空闲', () => {
  const status = (state: 'idle' | 'think' | 'work', doing: string | null, tasks_running = 0) => ({ state, doing, tasks_running }) as never;
  expect(floatView('待确认', status('work', '写文件'), 'idle', 0)).toEqual({ state: 'need', text: '待确认' });
  expect(floatView(null, status('think', '想一想'), 'idle', 0)).toEqual({ state: 'think', text: '想一想' });
  expect(floatView(null, status('idle', null, 2), 'idle', 0)).toEqual({ state: 'work', text: '2 个任务运行中' });
  expect(floatView(null, status('idle', null), 'idle', 0)).toEqual({ state: 'idle', text: '' });
  // 状态没取到时退回账本推出的数字。
  expect(floatView(null, null, 'idle', 3)).toEqual({ state: 'work', text: '3 个任务运行中' });
});

const status = (over: Partial<AgentStatus> = {}): AgentStatus => ({ state: 'idle', doing: null, turn_id: null, tasks_running: 0, ...over });
const look = (over: Partial<Parameters<typeof avatarState>[0]> = {}) =>
  avatarState({ connected: true, status: status(), working: false, steps: [], workerWriting: false, milestone: false, brain: null, ...over });

it('头像七态各自的条件', () => {
  expect(look({ connected: false })).toBe('connecting');
  expect(look({ status: null })).toBe('connecting');
  expect(look()).toBe('idle');
  expect(look({ working: true })).toBe('working');
  expect(look({ status: status({ tasks_running: 2 }) })).toBe('waiting_for_subagents');
  expect(look({ working: true, steps: [{ tool: 'write_file', status: 'running' }] })).toBe('making_something');
  expect(look({ working: true, steps: [{ tool: 'send_file', status: 'running' }] })).toBe('making_something');
  expect(look({ workerWriting: true, status: status({ tasks_running: 1 }) })).toBe('making_something');
  expect(look({ milestone: true })).toBe('milestone_level_up');
  // 打头的大脑用不了：没有能顶上的才算卡住，有备用的照常待命。
  const brain = (id: string, over = {}) => ({ id, kind: 'cli' as const, label: id, models: [], ...over });
  expect(look({ brain: { chain: ['claude'], brains: [brain('claude', { down: '限流' })] } })).toBe('stuck');
  expect(look({ brain: { chain: ['claude', 'codex'], brains: [brain('claude', { down: '限流' }), brain('codex')] } })).toBe('idle');
  expect(look({ brain: { chain: ['claude'], brains: [brain('claude')] } })).toBe('idle');
});

it('bot 和直连对话的脸：在跑是在执行，出错是卡住', () => {
  expect(['idle', 'running', 'failed'].map(status => convMood({ status: status as 'idle' }))).toEqual(['idle', 'working', 'stuck']);
});

it('头像优先级：连接中 > 里程碑 > 在做东西 > 在干活 > 等工人 > 空闲', () => {
  const all = { working: true, steps: [{ tool: 'write_file', status: 'running' as const }], workerWriting: true, milestone: true, status: status({ tasks_running: 1, turn_id: 'turn' }) };
  expect(look({ ...all, connected: false })).toBe('connecting');
  expect(look(all)).toBe('milestone_level_up');
  expect(look({ ...all, milestone: false })).toBe('making_something');
  expect(look({ ...all, milestone: false, workerWriting: false, steps: [{ tool: 'write_file', status: 'done' }] })).toBe('working');
  expect(look({ ...all, milestone: false, workerWriting: false, steps: [{ tool: 'bash', status: 'running' }] })).toBe('working');
  expect(look({ ...all, milestone: false, workerWriting: false, working: false })).toBe('waiting_for_subagents');
});

const task = (over: Partial<TaskView> = {}): TaskView => ({ id: 't', rev: 1, report_mode: 'phase', assignment_ids: ['a'], title: 't', worker: 'fake', branch: null, baseline: null,
  status: 'running', ticket_status: 'running', outcome: null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], events: [],
  wording: { recorded: '', delivered: null, confirmed: null }, ...over });
const plan = (s: PlanView['status']): PlanView => ({ id: 'p', turn_id: 't', title: 'p', status: s, stop_reason: null, rev: 1, steps: [], revisions: [] });

it('里程碑：只认见过且没结束的那单这次做完；第一次见到、做完以后再变（验收）、没做成的都不算', () => {
  const done = task({ status: 'completed', ticket_status: 'ended', outcome: 'done' });
  expect(taskFinished(task(), done)).toBe(true);
  expect(taskFinished(undefined, done)).toBe(false);
  expect(taskFinished(done, { ...done, accepted_at: '2026-12-02' })).toBe(true);
  expect(taskFinished(task(), { ...done, outcome: 'end' })).toBe(false);
  expect(taskFinished(task(), { ...done, outcome: 'failed' })).toBe(false);
  expect(taskFinished(task(), { ...done, outcome: 'cancelled' })).toBe(false);
  expect(planFinished(plan('active'), plan('done'))).toBe(true);
  expect(planFinished(undefined, plan('done'))).toBe(false);
  expect(planFinished(plan('done'), plan('done'))).toBe(false);
  expect(planFinished(plan('active'), plan('stopped'))).toBe(false);
});

it('工人在写文件：最后一次工具调用是 edit 且还没收尾', () => {
  const ev = (id: number, kind: WorkerEvent['kind'], payload: object): WorkerEvent => ({ id, assignment_id: 'a', kind, payload: JSON.stringify(payload), at: '' });
  const edit = ev(1, 'tool_call', { toolCallId: 'c1', kind: 'edit', status: 'pending', title: 'Write a.md' });
  expect(writingNow([edit])).toBe(true);
  expect(writingNow([edit, ev(2, 'tool_result', { toolCallId: 'c1', status: 'in_progress' })])).toBe(true);
  expect(writingNow([edit, ev(2, 'tool_result', { toolCallId: 'c1', status: 'completed' })])).toBe(false);
  expect(writingNow([edit, ev(2, 'tool_call', { toolCallId: 'c2', kind: 'read', status: 'pending' })])).toBe(false);
  expect(writingNow([edit, ev(2, 'message_chunk', { content: { text: '写着' } })])).toBe(true);
  expect(writingNow([ev(1, 'tool_call', { toolCallId: 'c1', kind: 'execute' })])).toBe(false);
  expect(writingNow([])).toBe(false);
});

it('元的头像：aria-hidden，带状态和尺寸，脸跟着状态走；挑过的形状和自己的图都画得出来', () => {
  const draw = (state: AvatarState, look?: Look) => renderToStaticMarkup(createElement(LooksContext.Provider, { value: { yuan: look, bots: [] } }, createElement(YuanAvatar, { state, size: 'row', animated: false })));
  const plain = draw('connecting');
  expect(plain).toContain('aria-hidden="true"'); expect(plain).toMatch(/class="yuan-av yuan-av-row[^"]*"/);
  expect(plain).toContain('data-avatar-state="connecting"'); expect(plain).toContain('data-shape="knobs"'); expect(plain).toContain('data-tint="lilac"');
  expect((['idle', 'working', 'making_something', 'waiting_for_subagents', 'milestone_level_up', 'stuck'] as const).map(state => /data-mood="(\w+)"/.exec(draw(state))?.[1]))
    .toEqual(['idle', 'working', 'working', 'waiting', 'done', 'stuck']);
  expect(draw('idle', { shape: 'flap', tint: 'rose' })).toContain('data-shape="flap"');
  expect(draw('idle', { image: 'abc.png' })).toContain('/api/looks/abc.png');
});

it('顶栏状态拆分：本地服务失联 vs 初始连接 vs 大脑限流/不可用与备用切换', () => {
  const claude = { id: 'claude', kind: 'cli' as const, label: 'Claude Code', models: [] };
  const codex = { id: 'codex', kind: 'cli' as const, label: 'Codex', models: [] };
  expect(mainHeadStatus({ connected: false, status: status(), avatar: 'connecting', brain: { chain: ['claude'], brains: [claude] } }))
    .toEqual({ icon: 'connectors', text: '服务已断开', tone: 'warn' });
  expect(convHeadStatus({ status: 'idle', doing: null }, '旁聊', false))
    .toEqual({ icon: 'connectors', text: '服务已断开', tone: 'warn' });
  expect(mainHeadStatus({ connected: true, status: null, avatar: 'connecting', brain: null }))
    .toEqual({ icon: 'connectors', text: '连接中' });
  expect(mainHeadStatus({ connected: true, status: status(), avatar: 'idle', brain: { chain: ['claude', 'codex'], brains: [{ ...claude, down: '限流' }, codex] } }))
    .toEqual({ icon: 'models', text: '限流 · 备用 Codex', tone: 'warn' });
  expect(mainHeadStatus({ connected: true, status: status(), avatar: 'idle', brain: { chain: ['claude'], brains: [{ ...claude, down: '限流' }] } }))
    .toEqual({ icon: 'cross', text: 'Claude Code限流', tone: 'warn' });
  expect(mainHeadStatus({ connected: true, status: status(), avatar: 'idle', brain: { chain: ['claude'], brains: [{ ...claude, unavailable: { reason: '未登录' } }] } }))
    .toEqual({ icon: 'cross', text: 'Claude Code未登录', tone: 'warn' });
  expect(mainHeadStatus({ connected: true, status: status(), avatar: 'idle', brain: { chain: [], brains: [claude] } }))
    .toEqual({ icon: 'models', text: '未选大脑', tone: 'warn' });
  // 正在干活时保留活动词，不被空闲就绪提示盖掉。
  expect(mainHeadStatus({ connected: true, status: status(), avatar: 'working', brain: { chain: ['claude', 'codex'], brains: [{ ...claude, down: '限流' }, codex] } }))
    .toEqual({ icon: 'wrench', text: '工作中' });
});
