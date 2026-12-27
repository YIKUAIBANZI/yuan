import type { TaskView, WorkerEvent } from '@yuan/shared';

/** 同一任务换成新视图，新任务放最前（和 /api/tasks 的顺序一致）。 */
export function mergeTask(tasks: TaskView[], task: TaskView): TaskView[] {
  const current = tasks.find((t) => t.id === task.id);
  if (current && task.rev < current.rev) return tasks;
  return current ? tasks.map((t) => (t.id === task.id ? task : t)) : [task, ...tasks];
}

/** 翻页或单取来的旧票接在后面；手上已有的取较新的那份。 */
export function addOlder(tasks: TaskView[], older: TaskView[]): TaskView[] {
  const fresh = new Map(older.map((task) => [task.id, task]));
  const merged = tasks.map((task) => { const next = fresh.get(task.id); fresh.delete(task.id); return next && next.rev > task.rev ? next : task; });
  return [...merged, ...fresh.values()];
}

/** 保留快照之后收到的视图；新任务在前，其余沿用快照顺序。快照只有一页：手上结束得早的那些接在后面。 */
export function mergeSnapshot(current: TaskView[], snapshot: TaskView[]): TaskView[] {
  const existing = new Map(current.map((task) => [task.id, task]));
  const ids = new Set(snapshot.map((task) => task.id));
  const extra = current.filter((task) => !ids.has(task.id));
  return [...extra.filter((task) => task.ticket_status !== 'ended'), ...snapshot.map((task) => {
    const prior = existing.get(task.id);
    return prior && prior.rev > task.rev ? prior : task;
  }), ...extra.filter((task) => task.ticket_status === 'ended')];
}

export function isBad(task: TaskView): boolean {
  return (task.ticket_status === 'waiting_user' && task.waiting_on !== 'paused') || task.status === 'failed' || task.status === 'unknown';
}

type Payload = {
  message?: unknown;
  title?: unknown;
  reason?: unknown;
  model?: unknown;
  tool?: unknown;
  outcome?: unknown;
  request?: { toolCall?: { title?: unknown } };
  content?: { text?: unknown };
};
const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);
const TOOL_OUTCOMES: Record<string, string> = { ok: '已调用', error: '出错', not_granted: '未授权给此任务', needs_approval: '待批准', blocked: '已禁止' };

/** 工人事件是数据：只取已知字段，一律当纯文本显示。 */
export function describeEvent(event: WorkerEvent): string {
  let payload: Payload = {};
  try {
    const parsed: unknown = JSON.parse(event.payload);
    if (parsed !== null && typeof parsed === 'object') payload = parsed as Payload;
  } catch {
    // 落盘的 payload 损坏时只显示种类。
  }
  switch (event.kind) {
    case 'worker_quota':
      return text(payload.message) ?? '工人额度用完';
    case 'tool_call':
      return text(payload.title) ?? '调用工具';
    case 'message_chunk':
      return text(payload.content?.text) ?? event.kind;
    case 'thought':
      return '思考中';
    case 'tool_result':
      return text(payload.title) ?? '工具有进展';
    case 'plan':
      return '更新计划';
    case 'permission_denied':
      return `已拒绝：${text(payload.request?.toolCall?.title) ?? '未知操作'}（${text(payload.reason) ?? '无原因'}）`;
    case 'external_tool':
      return `${text(payload.tool) ?? '外部工具'} · ${TOOL_OUTCOMES[text(payload.outcome) ?? ''] ?? '已调用'}`;
    case 'refs_snapshot':
      return '记下分支起点';
    case 'init_verified':
      return `启动核验通过${text(payload.model) === null ? '' : `：${text(payload.model) ?? ''}`}`;
    case 'init_rejected':
      return text(payload.reason) ?? '启动核验不符';
    case 'stop': {
      const reason = text(payload.reason);
      if (reason === 'end_turn') return '工人结束本轮';
      if (reason === 'cancelled') return '工人已停下';
      return reason ?? event.kind;
    }
    case 'unknown':
      return text(payload.reason) ?? event.kind;
    default:
      return event.kind;
  }
}

/**
 * 工人此刻在写文件：最后一个工具事件属于一次 kind 为 edit 的调用，且这次调用还没完成或失败。
 * kind 是 ACP 协议里工具调用自带的分类字段（claude、codex 和元自带的工人写文件都报 edit），不从标题猜。
 */
export function writingNow(events: readonly WorkerEvent[]): boolean {
  type Call = { toolCallId?: unknown; kind?: unknown; status?: unknown };
  const tools = events.filter(e => e.kind === 'tool_call' || e.kind === 'tool_result');
  const parse = (e: WorkerEvent): Call => { try { return JSON.parse(e.payload) as Call; } catch { return {}; } };
  const last = tools.at(-1);
  if (!last) return false;
  const update = parse(last);
  if (update.status === 'completed' || update.status === 'failed') return false;
  if (typeof update.kind === 'string') return update.kind === 'edit';
  // 进展更新里常不带 kind：回头找同一次调用的开头。
  const start = tools.findLast(e => e.kind === 'tool_call' && parse(e).toolCallId === update.toolCallId);
  return start !== undefined && parse(start).kind === 'edit';
}

/**
 * 线程步骤（Banz 11-08 a）：只要有工具标题的行——工具调用、工具更新、带工具标题的拒绝。
 * 同一次调用（toolCallId 相同）的后续更新只换成最新标题，不另起一行；相邻文字相同折成"×N"。
 * 没有人话的事件（核验、分支起点、工人自述、结束本轮、无标题的工具进展）不进步骤，只在原始详情里。
 */
export function stepEntries(events: readonly WorkerEvent[]): { key: number; text: string }[] {
  const steps: { key: number; text: string; base: string; count: number; call: string | null }[] = [];
  for (const event of events) {
    if (event.kind !== 'tool_call' && event.kind !== 'tool_result' && event.kind !== 'permission_denied') continue;
    let payload: Payload & { toolCallId?: unknown } = {};
    try {
      const parsed: unknown = JSON.parse(event.payload);
      if (parsed !== null && typeof parsed === 'object') payload = parsed as typeof payload;
    } catch { continue; }
    const denied = event.kind === 'permission_denied';
    const title = denied ? (text(payload.request?.toolCall?.title) === null ? null : describeEvent(event)) : text(payload.title);
    if (title === null) continue;
    const call = denied ? null : text(payload.toolCallId);
    const last = steps.at(-1);
    if (last && call !== null && last.call === call && last.count === 1) { last.base = last.text = title; continue; }
    if (last && last.base === title) { last.count += 1; last.text = `${title} ×${last.count}`; last.call = call; continue; }
    steps.push({ key: event.id, text: title, base: title, count: 1, call });
  }
  return steps.map(({ key, text }) => ({ key, text }));
}
