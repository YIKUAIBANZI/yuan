import type { AgentStatus, AgentStep, BrainResponse, BrainView, InboxItem, PlanView, SteerView, TaskView, WorkerEvent } from '@yuan/shared';
import type { IconName } from './icon.tsx';
import type { Mood } from './look.tsx';
import { activityText } from '@yuan/shared';
import { stepEntries } from './task-state.ts';
import { formatThreadTime } from './thread-state.ts';

// 界面线（ADR-050）：分组、状态词、浮窗状态全部从账本快照推导，不读模型文字。

const WORKER_LIVE: readonly TaskView['status'][] = ['queued', 'starting', 'running', 'stop_requested'];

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

/** 补一句气泡下的小字：没采纳前说"这一步写完接上"，采纳后"已采纳"，被拦/失败用账本措辞。 */
export function steerLabel(steer: Pick<SteerView, 'status' | 'wording'>): string {
  if (steer.status === 'adopted') return '已采纳';
  if (steer.status === 'recorded' || steer.status === 'cancelling' || steer.status === 'delivered') return '这一步写完接上';
  return steer.wording;
}

/** 主聊天时间分隔：第一条、跨了本地的一天、或与上一条隔了 30 分钟以上时显示；时间读不出不显示。 */
export function timeDivider(prev: string | undefined, current: string | undefined, now = new Date()): string | null {
  if (!current || !Number.isFinite(Date.parse(current))) return null;
  const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (prev && Number.isFinite(Date.parse(prev)) && sameDay(new Date(prev), new Date(current)) && Date.parse(current) - Date.parse(prev) < 30 * 60_000) return null;
  return formatThreadTime(current, now);
}

/** 意图帧里"元替你定的"片段切出来加底色；找不到的片段不硬加。 */
export function markSegments(text: string, marks: readonly string[]): { text: string; mark: boolean }[] {
  const out: { text: string; mark: boolean }[] = [];
  let rest = text;
  const wanted = marks.filter(m => m.length > 0);
  while (rest.length > 0) {
    let at = -1; let hit = '';
    for (const m of wanted) { const i = rest.indexOf(m); if (i >= 0 && (at < 0 || i < at || (i === at && m.length > hit.length))) { at = i; hit = m; } }
    if (at < 0) { out.push({ text: rest, mark: false }); break; }
    if (at > 0) out.push({ text: rest.slice(0, at), mark: false });
    out.push({ text: hit, mark: true }); rest = rest.slice(at + hit.length);
  }
  return out;
}

/** 主流任务行的"最新一句"：最后一条工人进展，思考中不算。 */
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

export function latestEventId(events: readonly WorkerEvent[]): number {
  return events.reduce((max, e) => Math.max(max, e.id), 0);
}

/** 已用时间：m:ss，一小时以上 h:mm:ss；时间无效返回 null，不猜。 */
export function elapsed(from: string | null | undefined, to: string | number | null | undefined): string | null {
  if (!from || to === null || to === undefined) return null;
  const start = Date.parse(from); const end = typeof to === 'number' ? to : Date.parse(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  const total = Math.floor((end - start) / 1000);
  const two = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(total / 3600); const m = Math.floor(total / 60) % 60; const s = total % 60;
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

export type FloatState = 'need' | 'work' | 'think' | 'idle';

/** 元的状态没取到时的退路：执行 > 思考 > 空闲，只看任务快照和回合状态。「需要你」只由待处理清单说（waiting.ts）。 */
export function floatState({ tasks, thinking }: { tasks: readonly TaskView[]; thinking: boolean }): FloatState {
  if (tasks.some(t => t.ticket_status !== 'ended' && WORKER_LIVE.includes(t.status))) return 'work';
  if (thinking) return 'think';
  return 'idle';
}

export const FLOAT_NAMES: Record<FloatState, string> = { idle: '空闲', think: '思考中', work: '工作中', need: '需要你' };

/** 元现在的样子和那句话。优先级：需要你 > 这一轮在做的 > 后台任务 > 空闲。status 没取到时退回由账本推出的状态。 */
export function floatView(needs: string | null, status: AgentStatus | null, fallback: FloatState, fallbackRunning: number): { state: FloatState; text: string } {
  if (needs) return { state: 'need', text: needs };
  if (status && status.state !== 'idle') return { state: status.state, text: status.doing ?? '' };
  const running = status ? status.tasks_running : fallbackRunning;
  if (running > 0) return { state: 'work', text: `${running} 个任务运行中` };
  return { state: status ? 'idle' : fallback === 'work' ? 'idle' : fallback, text: '' };
}

export type AvatarState = 'connecting' | 'idle' | 'working' | 'waiting_for_subagents' | 'making_something' | 'milestone_level_up' | 'stuck';

/** 头像下那行小字：一个样子一句，和头像那张脸对得上。 */
export type HeadStatus = { icon: IconName; text: string; tone?: 'warn' };
export const AVATAR_STATUS: Record<AvatarState, HeadStatus> = {
  connecting: { icon: 'connectors', text: '连接中' },
  idle: { icon: 'dot', text: '待命中' },
  working: { icon: 'wrench', text: '工作中' },
  waiting_for_subagents: { icon: 'clock', text: '等待工人交付' },
  making_something: { icon: 'pencil', text: '正在撰写' },
  milestone_level_up: { icon: 'check', text: '已完成' },
  stuck: { icon: 'cross', text: '受阻', tone: 'warn' },
};

type BrainLine = Pick<BrainResponse, 'chain' | 'brains'>;
/** 这会儿该谁答话：先后里第一家用得了的；都用不了就还是打头那家。 */
export function frontBrain({ chain, brains }: BrainLine): BrainView | undefined {
  const line = chain.map(id => brains.find(b => b.id === id)).filter(b => b !== undefined);
  return line.find(b => !b.down && !b.unavailable && !b.off) ?? line[0];
}
/** 打头的那家大脑用不了时的那句话；stuck 是后面也没有能顶上的，元这会儿答不了话。没选大脑不算卡住，是还没开始用。 */
function brainIssue(brain: BrainLine): { status: HeadStatus; stuck: boolean } | null {
  const head = brain.brains.find(b => b.id === brain.chain[0]);
  if (!head) return { status: { icon: 'models', text: '未选大脑', tone: 'warn' }, stuck: false };
  const issue = head.down ?? head.unavailable?.reason;
  if (!issue) return null;
  const fallback = brain.chain.slice(1).map(id => brain.brains.find(b => b.id === id)).find(b => b && !b.down && !b.unavailable && !b.off);
  return fallback
    ? { status: { icon: 'models', text: `${head.down ? `${head.down} · ` : ''}备用 ${fallback.label}`, tone: 'warn' }, stuck: false }
    : { status: { icon: 'cross', text: `${head.label}${issue}`, tone: 'warn' }, stuck: true };
}

export const CORE_DOWN_STATUS: HeadStatus = { icon: 'connectors', text: '服务已断开', tone: 'warn' };

/**
 * 元主线顶栏状态：把控制面存活（liveness：本地 core 断线 vs 等初始状态）和大脑就绪（readiness：首位大脑熔断/不可用与备用切换）拆开，
 * 不再混用一个「连接中」。正在干活、等工人或庆祝时优先展示活动状态。
 */
export function mainHeadStatus({ connected, status, avatar, brain }: {
  connected: boolean; status: AgentStatus | null; avatar: AvatarState; brain: BrainLine | null;
}): HeadStatus {
  if (!connected) return CORE_DOWN_STATUS;
  if (status === null) return AVATAR_STATUS.connecting;
  const issue = brain !== null && (avatar === 'idle' || avatar === 'stuck') ? brainIssue(brain) : null;
  return issue?.status ?? AVATAR_STATUS[avatar];
}

/** 元主线以外那几条的对话头小字：控制面断了优先报「服务已断开」，其余按 core 给的 doing 或 idle。 */
export function convHeadStatus(view: { status: 'idle' | 'running' | 'failed'; doing: string | null }, idle: string, connected = true): HeadStatus {
  if (!connected) return CORE_DOWN_STATUS;
  const text = view.doing ?? idle;
  return view.status === 'running' ? { icon: 'wrench', text } : view.status === 'failed' ? { icon: 'cross', text, tone: 'warn' } : { icon: 'dot', text };
}

/** 一条 bot 或直连对话的头像是哪张脸。 */
export const convMood = (view: { status: 'idle' | 'running' | 'failed' }): Mood => view.status === 'running' ? 'working' : view.status === 'failed' ? 'stuck' : 'idle';

/** 等哪一家等久了，头像下那行小字就换成这句。 */
export const askingStatus = (brain: NonNullable<AgentStatus['brain']>): HeadStatus => ({ icon: 'models', text: brain.switched ? `换到 ${brain.label}` : `等 ${brain.label}` });

/** 做完一件高兴多久，之后回到推出来的样子。 */
export const MILESTONE_MS = 8000;
// 元自己这两样工具是在做出一个文件。
const MAKING_TOOLS: readonly string[] = ['write_file', 'send_file'];

/**
 * 元头像的样子，优先级：连接中 > 里程碑 > 在做东西 > 在干活 > 等工人 > 卡住 > 空闲。卡住是打头的大脑用不了、又没有能顶上的。
 * working 是这一轮在跑（等回复、在流字、status 上有 turn_id）；steps 是这一轮的步骤；workerWriting 是有工人正在写文件。
 * status 还没到时一律算连接中：没有它就分不清空闲和在等工人。
 */
export function avatarState({ connected, status, working, steps, workerWriting, milestone, brain }: {
  connected: boolean; status: AgentStatus | null; working: boolean; steps: readonly Pick<AgentStep, 'tool' | 'status'>[]; workerWriting: boolean; milestone: boolean; brain: BrainLine | null;
}): AvatarState {
  if (!connected || status === null) return 'connecting';
  if (milestone) return 'milestone_level_up';
  if ((working && steps.some(s => s.status === 'running' && MAKING_TOOLS.includes(s.tool))) || workerWriting) return 'making_something';
  if (working) return 'working';
  if (status.tasks_running > 0) return 'waiting_for_subagents';
  if (brain !== null && brainIssue(brain)?.stuck) return 'stuck';
  return 'idle';
}

/** 一单刚做完：之前见过它且还没结束，这次结束且结果是做完。没见过的（第一次快照之前）不算。 */
export function taskFinished(prior: TaskView | undefined, next: TaskView): boolean {
  if (prior === undefined) return false;
  // 带仓库的活收工是 end、还等主人验收，那一刻不算做完；点了验收才算。
  const delivered = prior.ticket_status !== 'ended' && next.ticket_status === 'ended' && next.outcome === 'done';
  return delivered || (prior.accepted_at === null && next.accepted_at !== null);
}

/** 一份多步清单刚走完：同上，之前见过且还没完。 */
export function planFinished(prior: PlanView | undefined, next: PlanView): boolean {
  return prior !== undefined && prior.status !== 'done' && next.status === 'done';
}

export type ThemeChoice = 'system' | 'light' | 'dark';
const THEME_KEY = 'yuan.theme';

export function readTheme(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): ThemeChoice {
  try { const v = storage?.getItem(THEME_KEY); return v === 'light' || v === 'dark' ? v : 'system'; } catch { return 'system'; }
}
export function writeTheme(choice: ThemeChoice, storage: Pick<Storage, 'setItem' | 'removeItem'> | undefined = globalThis.localStorage): void {
  try { if (choice === 'system') storage?.removeItem(THEME_KEY); else storage?.setItem(THEME_KEY, choice); } catch { /* 存不了就只在本页生效。 */ }
}
export function applyTheme(choice: ThemeChoice, root: { dataset: DOMStringMap } | undefined = globalThis.document?.documentElement): void {
  if (!root) return;
  if (choice === 'system') delete root.dataset.theme; else root.dataset.theme = choice;
}

/** 看板的颜色，和日夜各管各的；淡紫是默认，不写不存。 */
export const COLORS = ['lilac', 'mono', 'blue', 'cyan', 'pink'] as const;
export type ColorChoice = typeof COLORS[number];
const COLOR_KEY = 'yuan.color';

export function readColor(storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): ColorChoice {
  try { return COLORS.find(c => c === storage?.getItem(COLOR_KEY)) ?? 'lilac'; } catch { return 'lilac'; }
}
export function writeColor(choice: ColorChoice, storage: Pick<Storage, 'setItem' | 'removeItem'> | undefined = globalThis.localStorage): void {
  try { if (choice === 'lilac') storage?.removeItem(COLOR_KEY); else storage?.setItem(COLOR_KEY, choice); } catch { /* 存不了就只在本页生效。 */ }
}
export function applyColor(choice: ColorChoice, root: { dataset: DOMStringMap } | undefined = globalThis.document?.documentElement): void {
  if (!root) return;
  if (choice === 'lilac') delete root.dataset.color; else root.dataset.color = choice;
}

/** 对话里可以收起来的两样：回话下面的来源模型、步骤行。没关过就是显示。 */
const SHOWN_KEYS = { brain: 'yuan.show-brain', steps: 'yuan.show-steps' } as const;
export type ChatPart = keyof typeof SHOWN_KEYS;

export function readShown(part: ChatPart, storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): boolean {
  try { return storage?.getItem(SHOWN_KEYS[part]) !== 'false'; } catch { return true; }
}
export function writeShown(part: ChatPart, shown: boolean, storage: Pick<Storage, 'setItem' | 'removeItem'> | undefined = globalThis.localStorage): void {
  try { if (shown) storage?.removeItem(SHOWN_KEYS[part]); else storage?.setItem(SHOWN_KEYS[part], 'false'); } catch { /* 存不了就只在本页生效。 */ }
}

/** 浏览器本地记的小偏好：工作区开合、已看过的进度。读写失败都当没有。 */
export function readLocal<T>(key: string, fallback: T, valid: (v: unknown) => v is T, storage: Pick<Storage, 'getItem'> | undefined = globalThis.localStorage): T {
  try { const raw = storage?.getItem(key); if (raw === null || raw === undefined) return fallback; const v: unknown = JSON.parse(raw); return valid(v) ? v : fallback; } catch { return fallback; }
}
/** 回写没写进去：要先写新的再删旧的那种，没写进去就别删。 */
export function writeLocal(key: string, value: unknown, storage: Pick<Storage, 'setItem'> | undefined = globalThis.localStorage): boolean {
  try { storage?.setItem(key, JSON.stringify(value)); return storage !== undefined; } catch { return false; }
}
/** 这个前缀下面现在有哪些键。 */
export function localKeys(prefix: string): string[] {
  try { return Array.from({ length: globalThis.localStorage?.length ?? 0 }, (_, i) => globalThis.localStorage.key(i) ?? '').filter(key => key.startsWith(prefix)); } catch { return []; }
}
export function removeLocal(key: string): void {
  try { globalThis.localStorage?.removeItem(key); } catch { /* 读写失败都当没有。 */ }
}
