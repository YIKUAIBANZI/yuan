import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import { LEDGER_ONLY_EVENT_KINDS, type InboxItem, type TaskView, type WorkerEvent } from '@yuan/shared';
import { taskActions, restartOf, type TaskOps } from '../../src/task-panel-actions.ts';
import { describeEvent, stepEntries } from '../../src/task-state.ts';
import { TaskStrip } from '../../src/task-thread.tsx';
import { groupTasks, statusOf, timeDivider } from '../../src/ui-state.ts';
import { everyOne, forAll, product, type Draw } from '../../../core/test/prop/kit.ts';
import { fakeOps } from '../fake-ops.ts';
import { fileURLToPath } from 'node:url';

const ZONE = process.env.TZ;
afterEach(() => { if (ZONE === undefined) delete process.env.TZ; else process.env.TZ = ZONE; vi.useRealTimers(); });

const ZONES = ['Asia/Shanghai', 'UTC', 'America/New_York', 'Australia/Lord_Howe', 'Pacific/Chatham', 'America/Havana'];

it('两条消息本地不同一天或隔了三十分钟就有时间分隔，否则没有', async () => {
  let crossed = 0; let apart = 0; let close = 0;
  const base = Date.UTC(2026, 0, 1);
  const MINUTE = 60_000;
  await forAll(d => {
    // 多半落在某天零点附近：跨天只差几分钟的才考得出来。
    const zone = d.pick(ZONES);
    const prev = base + d.int(0, 365) * 1440 * MINUTE + (d.bool() ? d.int(0, 47) * 30 + d.int(-20, 20) : d.int(0, 1439)) * MINUTE;
    const gap = d.pick([d.int(0, 29), d.int(0, 29), 29, 30, 31, d.int(30, 3000)]) * MINUTE + d.pick([-1, 0, 1]);
    return { zone, prev, next: prev + Math.max(0, gap) };
  }, ({ zone, prev, next }) => {
    process.env.TZ = zone;
    const day = (t: number) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
    const newDay = day(prev) !== day(next); const long = next - prev >= 30 * MINUTE;
    if (newDay && !long) crossed++; else if (long) apart++; else close++;
    expect(timeDivider(new Date(prev).toISOString(), new Date(next).toISOString()) !== null).toBe(newDay || long);
  }, { runs: 5000 });
  expect(crossed).toBeGreaterThan(20);
  expect(apart).toBeGreaterThan(300);
  expect(close).toBeGreaterThan(300);
});

// 事件种类从 core 源码里点名，新加的种类自动进来。
function eventKinds(): string[] {
  const root = fileURLToPath(new URL('../../../core/src/', import.meta.url));
  const found = new Set(['tool_call', 'tool_result', 'message_chunk', 'thought', 'plan', 'init_verified', 'init_rejected']);
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts')) continue;
    for (const m of readFileSync(join(root, file), 'utf8').matchAll(/\bevent\(\s*[\w.]+,\s*'([a-z_]+)'/g)) found.add(m[1] as string);
  }
  return [...found].filter(k => !(LEDGER_ONLY_EVENT_KINDS as readonly string[]).includes(k)).sort();
}
// 空内容时没有说法的几种：它们不进步骤行，只有拒绝那类会被说出来。
const UNWORDED = ['access_refused', 'core_push', 'delivery_check', 'judge', 'message_chunk', 'nudge', 'permission_pending', 'permission_settled', 'question_nudge', 'refs_drift', 'reject_abort', 'steer_cancel_result', 'stop', 'tmp_cleanup_failed', 'unknown', 'worker_error', 'worker_quota_choice'];

it('任何一种工人事件，上屏的步骤里都不是内部种类名', () => {
  const kinds = eventKinds();
  expect(kinds.length).toBeGreaterThan(25);
  const event = (kind: string, payload: object): WorkerEvent => ({ id: 1, assignment_id: 'a', kind, payload: JSON.stringify(payload), at: '' });
  const payloads = [{}, { title: '读文件', toolCallId: 'c' }, { request: { toolCall: { title: '推送' } }, reason: '不让' }, { reason: '断了', message: '满了', tool: '浏览器', model: 'm' }];
  const n = everyOne(product(kinds, payloads), ([kind, payload]) => {
    for (const step of stepEntries([event(kind, payload)])) expect(step.text.split(/[^a-z_]+/)).not.toContain(kind);
  });
  expect(n).toBe(kinds.length * payloads.length);
  expect(kinds.filter(k => describeEvent(event(k, {})) === k)).toEqual(UNWORDED);
  for (const k of kinds) expect(describeEvent(event(k, {}))).not.toBe('');
});

const task = (over: Partial<TaskView> = {}): TaskView => ({ id: 't', rev: 1, report_mode: 'phase', assignment_ids: ['a'], title: '导出', worker: 'fake', branch: null, baseline: null,
  status: 'completed', ticket_status: 'waiting_user', outcome: null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], events: [],
  wording: { recorded: '任务已记下', delivered: null, confirmed: null }, ...over });
const card = (d: Draw, i: number): InboxItem => {
  const base: InboxItem = { id: `i${i}`, kind: d.pick(['approval', 'question', 'alert'] as const), ref_id: 't', body: {}, status: 'open', created_at: '2026-01-01T00:00:00Z', context: { ticket_id: 't', task_title: '导出', worker: 'fake', worktree: null, branch: null } };
  const shape = d.int(0, 3);
  if (shape === 0) return { ...base, id: 'completion:a', kind: 'alert', body: { evidence: { verdict: d.pick(['fail', 'unknown', undefined]) } }, recovery: { ticket_id: 't', actions: [] } };
  if (shape === 1) return { ...base, kind: 'alert', body: d.pick([{ type: 'plan_stopped' }, { type: 'plan_unjudged', title: '第一步', note: '审核被你停止' }, { title: '任务超过预算' }, [{ name: 'HEAD' }]]) };
  return base;
};

it('等主人的任务都说得出为什么等，并且有处理它的入口', async () => {
  let checked = 0; let acceptable = 0; const reasons = new Set<string>();
  await forAll(d => {
    const waiting_on = d.pick([undefined, 'blocked', 'question', 'delegating'] as const);
    const t = task({ ticket_status: d.pick(['waiting_user', 'waiting_user', 'running'] as const), status: d.pick(['completed', 'failed', 'unknown', 'running', 'stopped'] as const), ...waiting_on && { waiting_on },
      ...d.bool() && { can_accept: d.bool() }, ...d.int(0, 4) === 0 && { worker_quota: { raw: '', reset_text: null, message: '工人额度用完' } }, controls: d.pick([['stop'], ['switch', 'stop'], ['pause', 'switch', 'stop']] as const).slice() });
    return { t, items: d.list(() => card(d, d.int(0, 9)), 0, 3) };
  }, ({ t, items }) => {
    const grouped = groupTasks([t], items);
    if (!grouped.pending.length) return;
    checked++;
    const mine = grouped.itemsOf(t.id);
    const reason = statusOf(t, mine).text;
    reasons.add(reason);
    expect(reason).not.toBe('');
    expect(reason).not.toBe('待你确认');
    const html = renderToStaticMarkup(createElement(TaskStrip, { task: t, items: mine, events: [], read: vi.fn(), changed: vi.fn(), ops: fakeOps() }));
    expect(html).toContain(reason);
    expect(html).toMatch(/aria-label="(更多任务操作|标记为已完成)"/);
    // core 说可以收下、又没有别的真等待时，一定给得出「标记为已完成」。
    if (t.can_accept === true && t.ticket_status === 'waiting_user' && !t.worker_quota && t.waiting_on !== 'question' && t.waiting_on !== 'delegating' && !mine.some(i => i.kind !== 'alert')) {
      acceptable++;
      expect(html).toContain('aria-label="标记为已完成"');
    }
  }, { runs: 1200 });
  expect(checked).toBeGreaterThan(300);
  expect(acceptable).toBeGreaterThan(20);
  expect(reasons.size).toBeGreaterThan(8);
});

it('给了换人控制的已结束单，菜单和行首都有重新执行', () => {
  const ops: TaskOps = { post: vi.fn(), get: vi.fn(), label: id => id, say: vi.fn(), open: vi.fn() };
  const n = everyOne(product([undefined, 'failed', 'cancelled'] as const, ['completed', 'failed', 'stopped', 'unknown'] as const, [false, true]), ([outcome, status, bot]) => {
    const t = task({ ticket_status: 'ended', outcome: outcome ?? null, status, controls: ['switch'], ...bot && { bot: { id: 'b', name: '研究员' } as NonNullable<TaskView['bot']> } });
    const actions = taskActions(t, ops);
    expect(actions.find(a => a.id === 'switch')?.label).toBe('重新执行');
    expect(restartOf(actions)?.id).toBe('switch');
  });
  expect(n).toBe(24);
});
