// 等主人处理的只有这一份清单：黄色角标、标题、程序坞角标、输入框上方的卡、右栏「待处理」都从它来，别处不另算。
import { panelKey } from '@yuan/shared';
import type { ChannelView, ConversationView, InboxItem, PanelItem, PanelRef, PlanView, TaskView } from '@yuan/shared';
import { channelWord, orderChannels } from './channel-text.ts';
import { projectTaskLists, type Grouped } from './ui-state.ts';

/** 每一项在右栏都是一行，点开就能处理。 */
export type WaitingEntry =
  | { kind: 'inbox'; item: InboxItem }
  | { kind: 'conversation'; conv: ConversationView }
  | { kind: 'channel'; channel: ChannelView }
  | { kind: 'skills'; count: number }
  | { kind: 'task'; task: TaskView; items: InboxItem[] };
/** hidden：主人从列表移除的，不算等他，只在「已收起」里能恢复。 */
export type Waiting = { list: WaitingEntry[]; hidden: WaitingEntry[] };

const CHANNEL_WAITS: readonly ChannelView['state'][] = ['disconnected', 'needs_scan', 'needs_binding'];

/** 能置顶、能移除的才有；渠道、技能、单张的卡没有。 */
export const refOf = (e: WaitingEntry): PanelRef | null => e.kind === 'task' ? { kind: 'task', id: e.task.id } : e.kind === 'conversation' ? { kind: 'conversation', id: e.conv.id } : null;

/** 主人从列表移除了的。移除以后又来要批、要答的，得回到清单里，不然没人看得见。 */
function removedFrom(panelItems: readonly PanelItem[]) {
  const at = new Map(panelItems.flatMap(i => i.dismissed_at ? [[panelKey(i), i.dismissed_at] as const] : []));
  return (ref: PanelRef, items: readonly InboxItem[]): boolean => { const when = at.get(panelKey(ref)); return when !== undefined && !items.some(i => i.created_at > when); };
}

export function waitingOf({ grouped, taskConvs, channels, skills }: {
  grouped: Pick<Grouped, 'loose' | 'pending' | 'itemsOf'>; taskConvs: readonly ConversationView[]; channels: ChannelView[]; skills: number;
}, panelItems: readonly PanelItem[]): Waiting {
  const inbox = (items: readonly InboxItem[]) => items.map((item): WaitingEntry => ({ kind: 'inbox', item }));
  const entries: WaitingEntry[] = [
    ...inbox(grouped.loose.filter(i => i.wait)),
    ...taskConvs.filter(c => c.status !== 'running').map((conv): WaitingEntry => ({ kind: 'conversation', conv })),
    ...orderChannels(channels).filter(c => CHANNEL_WAITS.includes(c.state)).map((channel): WaitingEntry => ({ kind: 'channel', channel })),
    ...(skills > 0 ? [{ kind: 'skills', count: skills } as const] : []),
    ...inbox(grouped.loose.filter(i => !i.wait)),
    ...grouped.pending.map((task): WaitingEntry => ({ kind: 'task', task, items: grouped.itemsOf(task.id) })),
  ];
  const removed = removedFrom(panelItems);
  const hidden = (e: WaitingEntry) => { const ref = refOf(e); return ref !== null && removed(ref, e.kind === 'task' ? e.items : []); };
  return { list: entries.filter(e => !hidden(e)), hidden: entries.filter(hidden) };
}

const ASK: Record<InboxItem['kind'], string> = { approval: '待批准', question: '待回答', alert: '待确认', wait: '待回复' };
// 不点就走不下去的在前：要批的、在问的、提醒；同样急的先来的在前。
const URGENCY: InboxItem['kind'][] = ['approval', 'question', 'alert', 'wait'];
export const byUrgency = (items: readonly InboxItem[]): InboxItem[] =>
  [...items].sort((a, b) => URGENCY.indexOf(a.kind) - URGENCY.indexOf(b.kind) || a.created_at.localeCompare(b.created_at));

/** 清单里挂着的卡。 */
export const waitingItems = (list: readonly WaitingEntry[]): InboxItem[] => list.flatMap(e => e.kind === 'inbox' ? [e.item] : e.kind === 'task' ? e.items : []);

/** 标题和头像上那句；清单空就是 null。一件说具体的，两件以上说件数。 */
export function needsYou(list: readonly WaitingEntry[]): string | null {
  const only = list[0];
  if (only === undefined) return null;
  if (list.length > 1) return `${list.length} 件事待处理`;
  if (only.kind === 'channel') return `${only.channel.label}${channelWord(only.channel.state).status}`;
  const card = byUrgency(waitingItems(list))[0];
  return card ? ASK[card.kind] : '1 件事待处理';
}

/** 哪些任务有没看过的进展：右栏里看得见的行才算，不然蓝点亮了找不到是哪一件。标记完成、收了尾的算看过。 */
export function freshTasks(grouped: Grouped, plans: readonly PlanView[], panelItems: readonly PanelItem[], eventsOf: Parameters<typeof projectTaskLists>[2], fresh: (task: TaskView) => boolean): Set<string> {
  const removed = removedFrom(panelItems);
  const shown = (kind: PanelRef['kind'], id: string) => !removed({ kind, id }, kind === 'task' ? grouped.itemsOf(id) : []);
  const { runningPlans, standaloneRunning, ended } = projectTaskLists(grouped, plans, eventsOf);
  const rows = [
    ...[...grouped.pending, ...standaloneRunning].filter(t => shown('task', t.id)),
    ...runningPlans.filter(p => shown('plan', p.plan.id)).flatMap(p => p.steps.flatMap(s => s.task ?? [])),
    ...ended.flatMap(e => e.settled ? [] : e.kind === 'task' ? (shown('task', e.task.id) ? [e.task] : []) : e.terminal && shown('plan', e.plan.id) ? [e.terminal] : []),
  ];
  return new Set(rows.filter(fresh).map(t => t.id));
}

/** 正在办的：几件、都是谁在做。和右栏「进行中」同一份，移除了的不算。 */
export function teamOf(grouped: Grouped, plans: readonly PlanView[], taskConvs: readonly ConversationView[], panelItems: readonly PanelItem[], eventsOf: Parameters<typeof projectTaskLists>[2], workerLabel: (id: string) => string): { count: number; names: string[] } {
  const removed = removedFrom(panelItems);
  const { runningPlans, standaloneRunning } = projectTaskLists(grouped, plans, eventsOf);
  const inPlans = runningPlans.filter(p => !removed({ kind: 'plan', id: p.plan.id }, []));
  const alone = standaloneRunning.filter(t => !removed({ kind: 'task', id: t.id }, grouped.itemsOf(t.id)));
  const talks = taskConvs.filter(c => c.status === 'running' && !removed({ kind: 'conversation', id: c.id }, []));
  const names = [...inPlans.flatMap(p => p.steps.flatMap(s => s.bot ?? (s.worker ? workerLabel(s.worker) : []))), ...alone.flatMap(t => t.bot?.name ?? (t.worker ? workerLabel(t.worker) : []))];
  return { count: inPlans.length + talks.length + alone.length, names: [...new Set(names)] };
}
