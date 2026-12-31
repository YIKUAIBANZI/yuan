import type { AgentStatus, AgentStep, BrainResponse, BrainView, PlanView, SteerView, TaskView, WorkerEvent } from '@yuan/shared';
import type { IconName } from './icon.tsx';
import type { Mood } from './look.tsx';
import { WORKER_LIVE } from '@yuan/shared';
import { formatThreadTime } from './thread-state.ts';

// 界面线（ADR-050）：浮窗状态从账本快照推导，不读模型文字。任务的分组和状态词和终端共用，在 shared 的 task-state。
export { awaitingDone, BOT_WORDS, botState, canAcceptPending, groupOf, groupTasks, judgingWord, latestLine, markOf, progressOf, projectTaskLists, statusOf, taskEndedAt, ticketOf, workLine } from '@yuan/shared';
export type { BotState, EndedEntry, Group, Grouped, Mark, PlanLiveStep, PlanRunningEntry, Tone } from '@yuan/shared';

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
