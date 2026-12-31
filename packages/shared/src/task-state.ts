// 任务此刻算哪一组、叫什么状态、画哪一枚记号、能对它做什么：全部从账本快照推导，不读模型文字。看板和终端 yuan chat 共用一份。
import { activityText } from './activity.ts';
import type { InboxItem, PlanView, TakeoverResponse, TaskControl, TaskView, WorkerEvent } from './ledger.ts';
import { panelKey, type PanelItem, type PanelRef } from './task-panel.ts';
import { taskTranscript } from './transcript.ts';

export const WORKER_LIVE: readonly TaskView['status'][] = ['queued', 'starting', 'running', 'stop_requested'];

/** 卡片属于哪张票：审批、上下文、恢复卡三处任取其一，都没有就是全局卡。 */
export function ticketOf(item: InboxItem): string | null {
  return item.approval?.ticket_id ?? item.context?.ticket_id ?? item.recovery?.ticket_id ?? null;
}

export type Group = 'running' | 'pending' | 'ended';
const DELEGATING = '工人提了问题，元正在处理';

/** 交给 bot 的票走到哪：没有工人和分支，也不用主人验收，只看票本身。 */
export type BotState = 'queued' | 'running' | 'asking' | 'done' | 'failed' | 'cancelled';
export const BOT_WORDS: Record<BotState, string> = { queued: '排队', running: '进行中', asking: '正在询问', done: '已完成', failed: '未完成', cancelled: '取消' };
const BOT_TONES: Record<BotState, Tone> = { queued: 'run', running: 'run', asking: 'run', done: 'done', failed: 'bad', cancelled: 'done' };

export function botState(task: Pick<TaskView, 'ticket_status' | 'outcome' | 'waiting_on'>): BotState {
  if (task.ticket_status === 'open') return 'queued';
  if (task.ticket_status !== 'ended') return task.waiting_on === 'question' ? 'asking' : 'running';
  if (task.outcome === 'done' || task.outcome === 'end') return 'done';
  return task.outcome === 'cancelled' ? 'cancelled' : 'failed';
}

/** 第 204 条口径。bot 的票没做完就是进行中，做完直接结束，不进「等你」；已结束的票只剩过期恢复卡时也不拖回「等你」；元在替主人答工人的，主人没有可做的，也算进行中。 */
export function groupOf(task: TaskView, items: readonly InboxItem[]): Group {
  const live = task.ticket_status === 'ended' ? items.filter(i => !i.recovery) : items;
  // 主人自己暂停的不算等他处理，挂着审批卡也一样（和 core 的分组一致）。
  if (task.waiting_on === 'paused') return 'running';
  if (live.length > 0) return 'pending';
  if (task.waiting_on === 'delegating') return 'running';
  if (task.bot) return task.ticket_status === 'ended' ? 'ended' : 'running';
  if (task.ticket_status !== 'ended') return WORKER_LIVE.includes(task.status) ? 'running' : 'pending';
  return 'ended';
}

/** 清单里的一步交了活、还没给结论：等的是元，不是主人；core 在跑核验才叫「核实中」。 */
export const judgingWord = (name: string) => `等待${name}审核`;

/** 工人做完、你还没标完成：归已结束，行首一个空勾、详情页头一个完成钮；交给 bot 或还在计划里跟着终点一起收的活不用标。 */
export function awaitingDone(task: TaskView): boolean {
  return !task.bot && !task.plan?.held && task.ticket_status === 'ended' && (task.outcome === 'done' || task.outcome === 'end') && task.accepted_at === null && task.branch_discarded_at === null && task.used_by === undefined;
}

export type Grouped = {
  /** 不属于任何任务（或任务不在列表里）的待你处理项，放列表最上面。 */
  loose: InboxItem[];
  running: TaskView[];
  pending: TaskView[];
  ended: TaskView[];
  itemsOf: (taskId: string) => InboxItem[];
};

export function groupTasks(tasks: readonly TaskView[], inbox: readonly InboxItem[]): Grouped {
  const ids = new Set(tasks.map(t => t.id));
  const byTask = new Map<string, InboxItem[]>();
  const loose: InboxItem[] = [];
  for (const item of inbox) {
    // 渠道掉线的 alert 由「断开的渠道」那行说，这里不再出一张没话可说的卡。
    if (item.status !== 'open' || item.ref_id?.startsWith('channel:')) continue;
    const id = ticketOf(item);
    if (id === null || !ids.has(id)) { loose.push(item); continue; }
    byTask.set(id, [...byTask.get(id) ?? [], item]);
  }
  const itemsOf = (id: string) => byTask.get(id) ?? [];
  const result: Grouped = { loose, running: [], pending: [], ended: [], itemsOf };
  // 被接手的票不单列：它在接手那张的详情里（对话流从它说起），列表里不出现两张看起来无关的单。
  for (const task of tasks) if (!task.taken_over_by) result[groupOf(task, itemsOf(task.id))].push(task);
  return result;
}

/** 什么时候结束的：账本没有单独的结束时间，验收、丢分支、最后一条工人事件，取先有的那个。 */
export const taskEndedAt = (task: TaskView, events: readonly WorkerEvent[]) =>
  task.ended_at ?? task.accepted_at ?? task.branch_discarded_at ?? events.at(-1)?.at ?? null;

export type PlanLiveStep = {
  key: string;
  title: string;
  worker: string | null;
  bot: string | null;
  status: 'running' | 'judging';
  task: TaskView | null;
};

export type PlanRunningEntry = {
  plan: PlanView;
  steps: PlanLiveStep[];
};

export type EndedEntry =
  | { kind: 'task'; task: TaskView; at: string | null; settled: boolean }
  | { kind: 'plan'; plan: PlanView; terminal: TaskView | null; at: string | null; settled: boolean };

/** 任务面板读模型投影：父计划与子票按归属归拢，顶层计数去重、活步挂在父计划下、结束步骤不再散落成孤儿行。 */
export function projectTaskLists(
  grouped: Grouped,
  plans: readonly PlanView[],
  eventsOf: (task: TaskView) => readonly WorkerEvent[],
): { runningPlans: PlanRunningEntry[]; standaloneRunning: TaskView[]; ended: EndedEntry[] } {
  const planById = new Map(plans.map(p => [p.id, p]));
  const activePlans = plans.filter(p => p.status === 'active');
  const activePlanIds = new Set(activePlans.map(p => p.id));
  const pendingIds = new Set(grouped.pending.map(t => t.id));
  const runningById = new Map(grouped.running.map(t => [t.id, t]));
  const allById = new Map<string, TaskView>();
  for (const t of [...grouped.running, ...grouped.pending, ...grouped.ended]) allById.set(t.id, t);

  const runningPlans: PlanRunningEntry[] = activePlans.map(plan => {
    const steps: PlanLiveStep[] = [];
    const seenTickets = new Set<string>();
    for (const s of plan.steps) {
      if (s.ticket_id !== null && pendingIds.has(s.ticket_id)) continue;
      if (s.status !== 'running' && s.status !== 'judging') continue;
      const task = s.ticket_id ? runningById.get(s.ticket_id) ?? allById.get(s.ticket_id) ?? null : null;
      if (task) seenTickets.add(task.id);
      steps.push({
        key: s.key,
        title: task?.title ?? s.title,
        worker: (task?.worker || s.worker) ?? null,
        bot: s.bot?.name ?? null,
        status: s.status,
        task,
      });
    }
    // 事件到达有先后：票已经在跑但计划快照还没切到 running 时，也挂到所属计划下，避免漏显或重复。
    for (const t of grouped.running) {
      if (t.plan?.id === plan.id && !seenTickets.has(t.id)) {
        seenTickets.add(t.id);
        steps.push({ key: t.plan.key, title: t.title, worker: t.worker || null, bot: t.bot?.name ?? null, status: 'running', task: t });
      }
    }
    return { plan, steps };
  });

  const standaloneRunning = grouped.running.filter(t => !(t.plan && activePlanIds.has(t.plan.id)));

  const endedByPlan = new Map<string, TaskView[]>();
  const ended: EndedEntry[] = [];
  for (const task of grouped.ended) {
    if (task.plan && planById.has(task.plan.id)) {
      const list = endedByPlan.get(task.plan.id);
      if (list) list.push(task); else endedByPlan.set(task.plan.id, [task]);
      continue;
    }
    ended.push({
      kind: 'task',
      task,
      at: taskEndedAt(task, eventsOf(task)),
      settled: !awaitingDone(task) && statusOf(task, []).tone === 'done' && !justStopped(task),
    });
  }

  for (const plan of plans) {
    if (plan.status === 'active') continue;
    const tickets = endedByPlan.get(plan.id) ?? [];
    let at: string | null = null;
    for (const t of tickets) {
      const tAt = taskEndedAt(t, eventsOf(t));
      if (tAt !== null && (at === null || tAt > at)) at = tAt;
    }
    if (at === null) at = plan.revisions.at(-1)?.at ?? null;
    const terminal = tickets.find(awaitingDone) ?? null;
    const settled = terminal === null && (plan.status === 'done' || plan.stop_reason === 'cancelled');
    ended.push({ kind: 'plan', plan, terminal, at, settled });
  }

  ended.sort((a, b) => (b.at ?? '').localeCompare(a.at ?? ''));
  return { runningPlans, standaloneRunning, ended };
}

/** 刚停下的留在外面，好让主人看见它、随时能重新执行；隔天才收进「已结束」。 */
const justStopped = (task: TaskView): boolean => (task.controls?.includes('switch') ?? false) && task.outcome === 'cancelled' && Date.now() - Date.parse(task.ended_at ?? task.events.at(-1)?.at ?? '') < 86_400_000;

export type Tone = 'run' | 'wait' | 'done' | 'bad';

/** 服务端用完整账本判定受阻票可否收下；快照与卡片到达有先后，眼前的真实等待仍优先。 */
export function canAcceptPending(task: TaskView, items: readonly InboxItem[]): boolean {
  return !task.bot && task.ticket_status === 'waiting_user' && task.accepted_at === null && task.branch_discarded_at === null
    && task.can_accept !== false && !task.worker_quota && task.waiting_on !== 'question' && task.waiting_on !== 'delegating'
    && !items.some(item => item.status === 'open' && (item.kind === 'approval' || item.kind === 'question'))
    && (task.can_accept === true || items.some(item => item.status === 'open' && item.id === `completion:${task.assignment_ids.at(-1)}` && item.recovery?.ticket_id === task.id));
}

function pendingReason(task: TaskView, items: readonly InboxItem[]): string {
  if (items.some(item => item.kind === 'approval')) return '待批准';
  if (task.worker_quota) return task.wording.confirmed ?? task.worker_quota.message;
  if (items.some(item => item.kind === 'question') || task.waiting_on === 'question') return '待回答';
  const recovery = items.find(item => item.recovery);
  if (recovery) {
    const body = recovery.body as { evidence?: { verdict?: string } } | null;
    const verdict = body?.evidence?.verdict;
    return verdict === 'fail' ? '核实未通过，待查看' : verdict === 'unknown' ? '核实存疑，待查看' : '核实受阻，待查看';
  }
  const alert = items.find(item => item.kind === 'alert');
  const body = alert?.body as { type?: string; title?: string } | null | undefined;
  if (body?.type === 'plan_stopped') return '清单已停止，待处理';
  if (body?.type === 'plan_unjudged') return '审核未得出结论，待处理';
  if (Array.isArray(body) && body.length > 0) return '仓库有额外变化，待处理';
  if (body?.title) return `${body.title}，待处理`;
  if (task.status === 'unknown') return '工人状态未知，待处理';
  if (task.status === 'failed') return '工人出错，待处理';
  if (task.waiting_on === 'blocked' || task.ticket_status === 'waiting_user' || items.length === 0) return '任务受阻，待处理';
  return '有提醒，待处理';
}

/** 用户看得到的状态词：只用中文，停止措辞跟账本（没确认不说已停止）。 */
export function statusOf(task: TaskView, items: readonly InboxItem[]): { group: Group; text: string; tone: Tone } {
  const group = groupOf(task, items);
  if (task.bot && group !== 'pending') { const state = botState(task); return { group, text: state === 'asking' ? `${BOT_WORDS.asking}${task.bot.asking ?? '元'}` : BOT_WORDS[state], tone: BOT_TONES[state] }; }
  if (group === 'running') {
    if (task.switching_to) return { group, text: '正在更换工人', tone: 'run' };
    if (task.pausing) return { group, text: '正在暂停', tone: 'run' };
    if (task.waiting_on === 'paused') return { group, text: '已暂停', tone: 'done' };
    if (task.waiting_on === 'delegating') return { group, text: DELEGATING, tone: 'run' };
    if (task.status === 'stop_requested') return { group, text: task.wording.delivered ?? task.wording.recorded, tone: 'run' };
    // 排队、启动中还没开工，说账本里已发生的那一步，不提前说"运行中"。
    if (task.status !== 'running') return { group, text: task.wording.delivered ?? task.wording.recorded, tone: 'run' };
    return { group, text: '运行中', tone: 'run' };
  }
  if (group === 'pending') {
    return { group, text: pendingReason(task, items), tone: 'wait' };
  }
  if (task.accepted_at !== null) return { group, text: '已完成', tone: 'done' };
  if (task.branch_discarded_at !== null) return { group, text: '分支已丢弃', tone: 'done' };
  if (task.used_by !== undefined) return { group, text: '并入下一步', tone: 'done' };
  if (awaitingDone(task)) return { group, text: '已交付', tone: 'done' };
  if (task.status === 'stopped') return { group, text: task.wording.confirmed ?? '已结束', tone: 'done' };
  if (task.outcome === 'failed' || task.status === 'failed') return { group, text: '任务失败', tone: 'bad' };
  return { group, text: '已结束', tone: 'done' };
}

/** 状态图标：在办、卡住、等主人、交付了等主人点完成、完成、失败、停着；清单里还有没轮到的、不做了的，活动里还有办了但没东西作证的。 */
export type Mark = 'run' | 'stuck' | 'wait' | 'review' | 'ok' | 'bad' | 'paused' | 'todo' | 'drop' | 'seen';

/** 画哪一枚，和 statusOf 的词同一套判定：停下的不画勾；交付了的是空心勾，主人点过才是实心。 */
export function markOf(task: TaskView, items: readonly InboxItem[], stuck = false): Mark {
  const { group, tone } = statusOf(task, items);
  if (group === 'pending') return 'wait';
  if (group === 'running') return task.waiting_on === 'paused' ? 'paused' : stuck ? 'stuck' : 'run';
  if (tone === 'bad') return 'bad';
  if (awaitingDone(task)) return 'review';
  return task.accepted_at === null && (task.status === 'stopped' || task.outcome === 'cancelled') ? 'paused' : 'ok';
}

/** 工人的步骤，一行一步。折法只有任务详情那一份，这里只把步骤挑出来。 */
export function stepEntries(events: readonly WorkerEvent[]): { key: number; text: string }[] {
  return taskTranscript(events).flatMap((entry) => entry.kind === 'tools' ? entry.steps.map(({ id, text }) => ({ key: id, text })) : []);
}

/** 折叠行的最近一步：和线程步骤同一口径，没有工具标题就返回 null（调用方显示状态词），不说"工具有进展"。 */
export function latestLine(events: readonly WorkerEvent[]): string | null {
  return stepEntries(events).at(-1)?.text ?? null;
}

/** 在跑的活此刻那一句：在等、在跑多久、卡在哪；正常往前走时就是最近一步。stuck 是没在往前走。 */
export function workLine(task: TaskView, events: readonly WorkerEvent[], now: number): { text: string | null; stuck: boolean } {
  if (task.waiting_on === 'delegating') return { text: DELEGATING, stuck: false };
  const a = task.activity && activityText(task.activity, now);
  return { text: a?.text ?? latestLine(events), stuck: a?.stuck ?? false };
}

/** 进度圈画多满：工人列了待办清单按完成项算；交了在核实算九成；都没有给 null，圈转一小段。 */
export function progressOf(task: TaskView): number | null {
  const listed = task.progress && task.progress.total > 0 ? task.progress.done / task.progress.total : null;
  return task.activity?.doing === 'verify' ? Math.max(listed ?? 0, 0.9) : listed;
}

/** 主人从列表移除了的。移除以后又来要批、要答的，得回到清单里，不然没人看得见。 */
export function removedFrom(panelItems: readonly PanelItem[]) {
  const at = new Map(panelItems.flatMap(i => i.dismissed_at ? [[panelKey(i), i.dismissed_at] as const] : []));
  return (ref: PanelRef, items: readonly InboxItem[]): boolean => { const when = at.get(panelKey(ref)); return when !== undefined && !items.some(i => i.created_at > when); };
}

/** 主人现在能不能把它标成已完成。 */
export const canFinish = (task: TaskView, items: readonly InboxItem[]): boolean => canAcceptPending(task, items) || (awaitingDone(task) && groupOf(task, items) === 'ended');

/** 对一件任务能做的事和它在菜单里的叫法；怎么发出去由各端自己接。 */
export type TaskVerb = { id: 'pause' | 'resume' | 'accept' | 'switch' | 'say' | 'stop'; label: string };
export function taskVerbs(task: TaskView, accept: boolean): TaskVerb[] {
  const ended = task.ticket_status === 'ended';
  const has = (control: TaskControl) => task.controls?.includes(control) ?? false;
  const redo = ended && has('switch');
  return [
    ...has('pause') ? [{ id: 'pause', label: '暂停' } as const] : has('resume') ? [{ id: 'resume', label: '继续' } as const] : [],
    ...accept ? [{ id: 'accept', label: '标记为已完成' } as const] : [],
    ...has('switch') ? [{ id: 'switch', label: redo ? '重新执行' : '更换工人' } as const] : [],
    ...!task.bot && !redo ? [{ id: 'say', label: ended ? '继续修改…' : '补充说明…' } as const] : [],
    ...has('stop') ? [{ id: 'stop', label: '停止任务' } as const] : [],
  ];
}
/** 换工人名单里跟在名字后面的那个词。 */
export const takeoverNote = (o: TakeoverResponse['options'][number]): string | undefined => o.same ? '重试' : o.recommended ? '推荐' : undefined;
