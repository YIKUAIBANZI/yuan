// Mac 应用的系统通知：从看板手上的快照算出该说哪几件、说过的不再说。发到系统那一步在 desktop-notices.tsx 和壳里。
import { inboxSentence } from '@yuan/shared';
import type { ConversationView, InboxItem, NoticeCommand, NoticePermission, NoticeTarget, PlanView, TaskView } from '@yuan/shared';
import { convTitle } from './conversations.ts';
import { planCount } from './plan-page.tsx';
import { taskText, waitWord } from './task-thread.tsx';
import { workerIdLabel, type WorkerLabel } from './workers.ts';
import { readLocal, statusOf, ticketOf, writeLocal, type Grouped } from './ui-state.ts';

export type NoticeBridge = { postMessage: (command: NoticeCommand) => Promise<unknown> };
/** 只有 Mac 壳里有；普通浏览器里没有通知这回事。 */
export const noticeBridge = (): NoticeBridge | undefined => (window as unknown as { webkit?: { messageHandlers?: { yuanNotify?: NoticeBridge } } }).webkit?.messageHandlers?.yuanNotify;
export const noticeState = (bridge: NoticeBridge) => bridge.postMessage({ op: 'state' }) as Promise<NoticePermission>;

const ON_KEY = 'yuan.notify';
export const noticesOn = () => readLocal(ON_KEY, true, (v): v is boolean => typeof v === 'boolean');
export const setNoticesOn = (on: boolean) => writeLocal(ON_KEY, on);

export type Notice = { key: string; title: string; body: string; open: NoticeTarget };
/** open：正等着主人的。live：正在跑的。over：跑完了的，看着它跑过才说。live 和 over 用同一个 key 对上。 */
export type Found = { open: Notice[]; live: string[]; over: Notice[] };

const line = (...parts: (string | null | undefined)[]) => parts.filter(Boolean).join(' · ');

export function findNotices({ grouped, plans, taskConvs, workerLabel = workerIdLabel }: { grouped: Grouped; plans: readonly PlanView[]; taskConvs: readonly ConversationView[]; workerLabel?: WorkerLabel }): Found {
  const open: Notice[] = [];
  const item = (i: InboxItem, title: string, target: NoticeTarget) => { open.push({ key: `inbox:${i.id}`, title, body: line(waitWord(i), inboxSentence(i, workerLabel)), open: target }); };
  for (const i of grouped.loose) {
    if (i.wait) open.push({ key: `inbox:${i.id}`, title: i.wait.title, body: line('待回复', i.wait.missing), open: { kind: 'wait', id: i.wait.id } });
    else item(i, ticketOf(i) === null ? '提醒' : taskText(i.context?.task_title ?? '提醒', '任务'), { kind: 'inbox', id: i.id });
  }
  for (const task of grouped.pending) {
    const items = grouped.itemsOf(task.id);
    const asks = items.filter(i => i.kind === 'approval' || i.kind === 'question');
    for (const i of asks) item(i, task.title, task.bot ? { kind: 'inbox', id: i.id } : { kind: 'task', id: task.id });
    // 同一趟卡住可能先后来提醒、核实没过两张卡，只说一次。光是状态还没跟上的（没有卡、也没说受阻）不算卡住。
    if (asks.length === 0 && (items.length > 0 || task.waiting_on === 'blocked')) {
      open.push({ key: `stuck:${task.id}:${task.assignment_ids.at(-1) ?? ''}`, title: task.title, body: statusOf(task, items).text, open: { kind: 'task', id: task.id } });
    }
  }
  const over: Notice[] = [];
  // 清单里的一步做完不单说，整份走完说一次；主人自己取消、收下、丢掉的不用再告诉主人。
  const told = (t: TaskView) => !t.plan && !t.used_by && t.outcome !== 'cancelled' && t.accepted_at === null && t.branch_discarded_at === null;
  for (const task of grouped.ended) if (told(task)) over.push({ key: `task:${task.id}`, title: task.title, body: statusOf(task, []).text, open: { kind: 'task', id: task.id } });
  for (const plan of plans) if (plan.status === 'done') { const n = planCount(plan); over.push({ key: `plan:${plan.id}`, title: plan.title, body: `已交付 · ${n.done}/${n.total} 步`, open: { kind: 'plan', id: plan.id } }); }
  for (const c of taskConvs) if (c.status !== 'running') over.push({ key: `conv:${c.id}`, title: convTitle(c), body: line(c.status === 'failed' ? '受阻' : '待查看', c.last?.text), open: { kind: 'conv', id: c.id } });
  return {
    open, over,
    live: [...[...grouped.running, ...grouped.pending].map(t => `task:${t.id}`), ...plans.filter(p => p.status === 'active').map(p => `plan:${p.id}`), ...taskConvs.filter(c => c.status === 'running').map(c => `conv:${c.id}`)],
  };
}

/** 说过的和看着在跑的，值是最后一次见到的时刻。存在本机，重启后不把旧的重说一遍。 */
export type Told = { open: Record<string, number>; live: Record<string, number> };
const TOLD_KEY = 'yuan.notices';
const isTold = (v: unknown): v is Told => typeof v === 'object' && v !== null && 'open' in v && 'live' in v;
export const readTold = (): Told | null => readLocal<Told | null>(TOLD_KEY, null, isTold);
export const writeTold = (told: Told) => writeLocal(TOLD_KEY, told);
const DAY = 86400_000;
// 这么久没再见到的才忘：快照可能一时不全，不能一没看见就当没说过。
const KEEP = 30 * DAY;

/** 这一刻该说哪几件，以及说完以后的账。头一回（没有账）只记不说：装上就把攒着的全弹一遍没有意义。 */
export function settle(told: Told | null, found: Found, now: number): { told: Told; due: Notice[] } {
  const due = told === null ? [] : [...found.open.filter(n => !(n.key in told.open)), ...found.over.filter(n => n.key in told.live || found.live.includes(n.key))];
  const keep = (old: Record<string, number>, seen: string[]) => {
    const next = Object.fromEntries(Object.entries(old).filter(([, at]) => now - at < KEEP));
    // 一直在的一天记一次就够，不必每次都写盘。
    for (const key of seen) if (!(key in next) || now - (next[key] ?? 0) > DAY) next[key] = now;
    return next;
  };
  const over = new Set(found.over.map(n => n.key));
  const live = Object.fromEntries(Object.entries(keep(told?.live ?? {}, found.live)).filter(([key]) => !over.has(key)));
  return { due, told: { open: keep(told?.open ?? {}, found.open.map(n => n.key)), live } };
}
