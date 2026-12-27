import { describe, expect, it } from 'vitest';
import type { AssignmentStatus, InboxItem, TaskView, WorkerEvent } from '@yuan/shared';
import { describeApproval } from '@yuan/shared';
import { describeEvent, isBad, mergeSnapshot, mergeTask } from '../src/task-state.ts';

const task = (id: string, status: AssignmentStatus): TaskView => ({
  id, rev: 1, report_mode: 'phase', assignment_ids: [], title: id, worker: 'claude-code', branch: null, baseline: null, status, ticket_status: 'running', outcome: null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [],
  wording: { recorded: '任务已记下', delivered: null, confirmed: null }, events: [],
});
const event = (kind: string, payload: unknown): WorkerEvent => ({
  id: 1, assignment_id: 'a', kind, payload: typeof payload === 'string' ? payload : JSON.stringify(payload), at: '2026-11-03T00:00:00Z',
});

describe('任务列表', () => {
  it('更新替换原任务，新任务放最前', () => {
    const list = [task('b', 'running'), task('a', 'running')];
    expect(mergeTask(list, task('a', 'completed')).map((t) => [t.id, t.status])).toEqual([['b', 'running'], ['a', 'completed']]);
    expect(mergeTask(list, task('c', 'queued')).map((t) => t.id)).toEqual(['c', 'b', 'a']);
  });

  it('等 Banz 处理的单标红：工人结束了，但事情没完', () => {
    const waiting = { ...task('w', 'completed'), ticket_status: 'waiting_user' as const };
    expect(isBad(waiting)).toBe(true);
  });

  it('失败和未知才标红，停止请求和已停止不算', () => {
    expect(['failed', 'unknown', 'stop_requested', 'stopped', 'completed'].map((s) => isBad(task('a', s as AssignmentStatus)))).toEqual([true, true, false, false, false]);
  });
});

describe('事件文案', () => {
  it('工具调用显示标题', () => {
    expect(describeEvent(event('tool_call', { title: 'Write a.test.ts' }))).toBe('Write a.test.ts');
  });

  it('正常结束和停止用人话，其他原因原样显示', () => {
    expect(describeEvent(event('stop', { reason: 'end_turn' }))).toBe('工人结束本轮');
    expect(describeEvent(event('stop', { reason: 'cancelled' }))).toBe('工人已停下');
    expect(describeEvent(event('stop', { reason: 'refusal' }))).toBe('refusal');
  });

  it('被拒绝的操作写明操作和原因', () => {
    expect(describeEvent(event('permission_denied', { request: { toolCall: { title: 'Read /etc/passwd' } }, reason: '路径越界或受保护' }))).toBe('已拒绝：Read /etc/passwd（路径越界或受保护）');
  });

  it('字段类型不对或 payload 损坏时不崩，退回种类', () => {
    expect(describeEvent(event('tool_call', { title: { html: '<b>' } }))).toBe('调用工具');
    expect(describeEvent(event('stop', '{坏的'))).toBe('stop');
    expect(describeEvent(event('other', {}))).toBe('other');
    expect(describeEvent(event('message_chunk', { content: { type: 'text', text: '<b>数据</b>' } }))).toBe('<b>数据</b>');
    expect(describeEvent(event('message_chunk', { content: { type: 'image' } }))).toBe('message_chunk');
    expect(describeEvent(event('thought', { content: { text: '不外露' } }))).toBe('思考中');
    expect(describeEvent(event('tool_result', {}))).toBe('工具有进展');
    expect(describeEvent(event('plan', {}))).toBe('更新计划');
  });

  it('外部工具调用显示工具名和结果', () => {
    expect(['ok', 'error', 'not_granted', 'needs_approval'].map((outcome) => describeEvent(event('external_tool', { tool: 'notes.send_message', outcome }))))
      .toEqual(['notes.send_message · 已调用', 'notes.send_message · 出错', 'notes.send_message · 未授权给此任务', 'notes.send_message · 待批准']);
  });
});

describe('外部工具的审批卡', () => {
  const card = (category: string, worker?: string): InboxItem => ({ id: 'i', kind: 'approval', ref_id: 'a', body: {}, status: 'open', created_at: '',
    ...(worker && { context: { task_title: '周报', worker, worktree: null, branch: null } }),
    approval: { id: 'a', ticket_id: 't', action: 'external_tool', status: 'pending', decided_at: null,
      detail: { action: 'external_tool', category, tool: 'notes.send_message', text: 'notes.send_message {"to":"小王"}' } } } as InboxItem);

  it('标题说往外发还是花钱，范围是工具名和参数', () => {
    expect(describeApproval(card('external_send', 'claude-code'))).toEqual({ title: 'claude-code 要对外发送', scope: 'notes.send_message {"to":"小王"}', attempted: null });
    expect(describeApproval(card('spend')).title).toBe('工人 要花钱');
  });
});

it('旧 rev 不覆盖新，相等 rev 替换', () => {
  const current = [{ ...task('a', 'running'), rev: 3 }];
  expect(mergeTask(current, { ...task('a', 'queued'), rev: 2 })).toBe(current);
  expect(mergeTask(current, { ...task('a', 'completed'), rev: 3 })[0]?.status).toBe('completed');
});
it('旧快照不盖 SSE 新状态，快照后出现的任务保留在最前，其余按快照排序', () => {
  const current = [{ ...task('new', 'running'), rev: 5 }, { ...task('a', 'completed'), rev: 4 }, { ...task('b', 'queued'), rev: 1 }];
  const snapshot = [{ ...task('b', 'running'), rev: 3 }, { ...task('a', 'running'), rev: 2 }];
  expect(mergeSnapshot(current, snapshot)).toEqual([current[0], snapshot[0], current[1]]);
});
