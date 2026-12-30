import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { AgentStatus, ChannelView, InboxItem, InboxResponse, MetaResponse, PlanView, PulseView, ScheduleView, SuggestionView, TaskView, TasksResponse, ThreadView, ThreadsResponse } from '@yuan/shared';
import type { ForgetPreview } from '@yuan/shared/forget';
import { createBoot, type Boot } from '../boot.ts';
import { useBots } from '../bots.ts';
import { useBrain } from '../brain.tsx';
import { useConversations } from '../conversations.ts';
import type { EventStore } from '../event-state.ts';
import { useReceipts } from '../receipts.tsx';
import { readConv } from '../route.ts';
import type { Route } from '../route.ts';
import type { Schedules } from '../schedules-pane.tsx';
import { useSettingChanges } from '../settings/changes.tsx';
import { addOlder, mergeSnapshot } from '../task-state.ts';
import type { BoardRead } from '../task-thread.tsx';
import { MILESTONE_MS, readLocal, writeLocal } from '../ui-state.ts';
import { useSynced } from '../synced.ts';
import { useStream } from '../use-stream.ts';
import { useWorkers } from '../workers.ts';
import type { Chat } from './use-chat.ts';

const SEEN_KEY = 'yuan.seen';
const isSeen = (v: unknown): v is Record<string, number> => typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every(n => typeof n === 'number');

/** 看板对 core 说话的两个口：read 是各处用的，首屏那几份合着要（combined）时从那一次里取。 */
export function useBoardRead(onUnpaired: () => void, combined: boolean) {
  // 会话被吊销或过期时任何接口都会 401：卸载看板，已显示的内容一起丢掉。
  const net = useCallback(async (path: string, init?: RequestInit) => {
    // core 的写请求不带 JSON 头一律回 415，没正文的（停、在访达中显示、立即跑、渠道断开）也算，在这里统一带上。
    const headers = new Headers(init?.headers);
    if (init?.method && !headers.has('content-type')) headers.set('content-type', 'application/json');
    const response = await fetch(path, { ...init, headers });
    if (response.status === 401) onUnpaired();
    return response;
  }, [onUnpaired]);
  const bootRef = useRef<Boot | null>(null);
  if (combined) bootRef.current ??= createBoot(readConv());
  const boot = bootRef.current;
  const read = useCallback((path: string, init?: RequestInit) => boot?.take(path, init, net) ?? net(path, init), [boot, net]);
  return { read, boot };
}

export type CoreData = ReturnType<typeof useCoreData>;

/** core 那边的东西在看板上的一份：任务、等你、定时、渠道……连上时整份拉，之后跟着事件流走。事件流也在这里开。 */
export function useCoreData(read: BoardRead, boot: Boot | null, chat: Chat) {
  const { dispatch, known } = chat;
  const [meta, metaSync] = useSynced<MetaResponse | null>(null);
  const [connected, setConnected] = useState(true);
  const [tasks, setTasks] = useState<TaskView[]>([]);
  const [workerEvents, setWorkerEvents] = useState<EventStore>({});
  const [eventsIncomplete, setEventsIncomplete] = useState(false);
  const [inbox, inboxSync] = useSynced<InboxItem[]>([]);
  const [threads, threadsSync] = useSynced<ThreadView[]>([]);
  const [plans, plansSync] = useSynced<PlanView[]>([]);
  const [schedules, setSchedules] = useState<Schedules>('loading');
  const [pulse, setPulse] = useState<PulseView | null>(null);
  const [agent, setAgent] = useState<AgentStatus | null>(null);
  const [channels, setChannels] = useState<ChannelView[]>([]);
  const [forgets, forgetsSync] = useSynced<ForgetPreview[]>([]);
  const [suggestions, setSuggestions] = useState<SuggestionView[]>([]);
  // 元每说完一轮加一：记忆页据此重读。
  const [turns, setTurns] = useState(0);
  // 更早结束的任务翻到哪了：undefined 是没有更早的，null 是翻完了。
  const olderCursor = useRef<string | null | undefined>(undefined);
  const olderQueue = useRef(Promise.resolve());
  // 设置被改了一次加一：元改设置的流水重拉。
  const [settingsRev, setSettingsRev] = useState(0);
  // 初识变了一次加一；邮箱连没连看的是设置，设置变了也重读。
  const [introRev, setIntroRev] = useState(0);
  const brain = useBrain(read);
  const workers = useWorkers(read);
  const convs = useConversations(read, tasks.map(t => t.title));
  const bots = useBots(read);

  const refreshMeta = useCallback(async () => {
    try {
      await metaSync.pull(async () => { const response = await read('/api/meta'); return response.ok ? await response.json() as MetaResponse : null; });
    } catch {
      // 连接状态由事件流负责显示，连上后会重拉。
    }
  }, [read]);

  const refreshTasks = useCallback(async (signal?: AbortSignal): Promise<number | null> => {
    try {
      let cursor: number | null = null;
      await plansSync.pull(async () => {
        const response = await read('/api/tasks', { signal });
        if (!response.ok) return null;
        const snapshot = await response.json() as TasksResponse;
        if (signal?.aborted) return null;
        // 这一页最早结束的那张手上没有，和翻过的就接不上：断线时结束的多过一页。从它重新往下翻。
        if (snapshot.more && !shown.current.tasks.some((t) => t.id === snapshot.next_before && t.ticket_status === 'ended')) olderCursor.current = snapshot.next_before;
        setTasks((list) => mergeSnapshot(list, snapshot.tasks));
        cursor = snapshot.worker_event_cursor;
        return snapshot.plans;
      });
      return cursor;
    } catch {
      return null;
    }
  }, [read]);

  const loadOlder = useCallback((all?: boolean) => {
    olderQueue.current = olderQueue.current.then(async () => {
      while (olderCursor.current) {
        const response = await read(`/api/tasks?before=${encodeURIComponent(olderCursor.current)}&limit=${all ? 500 : 50}`);
        if (!response.ok) return;
        const page = await response.json() as TasksResponse;
        olderCursor.current = page.next_before ?? null;
        setTasks((list) => addOlder(list, page.tasks));
        if (!all) return;
      }
    }).catch(() => { /* 下次滚到底或搜索时再取。 */ });
  }, [read]);
  const refreshInbox = useCallback(async () => { try { await inboxSync.pull(async () => { const response = await read('/api/inbox'); return response.ok ? (await response.json() as InboxResponse).items : null; }); } catch { /* 重连时重新取快照。 */ } }, [read]);
  const refreshThreads = useCallback(async () => { try { await threadsSync.pull(async () => { const response = await read('/api/threads'); if (!response.ok) return null; const { threads } = await response.json() as ThreadsResponse; return Array.isArray(threads) ? threads : null; }); } catch { /* 重连时重取。 */ } }, [read]);
  const refreshForgets = useCallback(async () => { try { await forgetsSync.pull(async () => { const response = await read('/api/memory/forget/proposals'); return response.ok ? (await response.json() as { proposals: ForgetPreview[] }).proposals : null; }); } catch { /* 重连时重取。 */ } }, [read]);
  const changed = useCallback(() => { void refreshTasks(); void refreshInbox(); }, [refreshTasks, refreshInbox]);
  // 里程碑那一段放到什么时候；放着的时候再来一单不重头放。
  const [milestoneUntil, setMilestoneUntil] = useState<number | null>(null);
  const onMilestone = useCallback(() => { setMilestoneUntil(until => until !== null && until > Date.now() ? until : Date.now() + MILESTONE_MS); }, []);
  const shown = useRef({ tasks, plans, forgets: 0 });
  // 流只在连上时接一次处理函数；切过去要用当下这一拍的换对话函数，所以经 ref 转一手。
  const followSide = useRef<(id: string) => void>(() => undefined);
  useStream(read, { dispatch, known, setConnected, setTasks, setPlans: plansSync.push, setWorkerEvents, setEventsIncomplete, setAgent, setChannels, setSchedules, setSuggestions, setPulse, setTurns, setSettingsRev, setIntroRev, shown, onMilestone,
    onOpened: id => followSide.current(id),
    refresh: chat.io.refresh, refreshMeta, refreshTasks, refreshInbox, refreshThreads, refreshForgets, refreshBrain: brain.refresh, refreshWorkers: workers.refresh, refreshConversations: convs.refresh, refreshBots: bots.refresh, conv: chat.io.convRef, boot, catchUp: chat.io.catchUp });
  useEffect(() => { shown.current = { tasks, plans, forgets: forgets.length }; }, [tasks, plans, forgets]);
  useEffect(() => {
    if (milestoneUntil === null) return;
    const timer = setTimeout(() => setMilestoneUntil(null), milestoneUntil - Date.now());
    return () => clearTimeout(timer);
  }, [milestoneUntil]);
  // 元在聊天里改过的设置。
  const settingChanges = useSettingChanges(read, settingsRev);
  const receipts = useReceipts(read, turns);

  const mergeChannel = useCallback((view: ChannelView) => setChannels(list => list.map(c => c.id === view.id ? view : c)), []);
  const mergeSchedule = useCallback((view: ScheduleView) => setSchedules(list => Array.isArray(list) ? list.map(x => x.id === view.id ? view : x) : list), []);

  return {
    meta, connected, tasks, setTasks, plans, workerEvents, eventsIncomplete, inbox, threads, schedules, setSchedules, pulse, setPulse, agent, channels, forgets, suggestions, setSuggestions,
    turns, setTurns, settingsRev, introRev, milestone: milestoneUntil !== null, brain, workers, convs, bots, settingChanges, receipts, olderCursor, followSide,
    refreshMeta, refreshInbox, refreshForgets, loadOlder, changed, mergeChannel, mergeSchedule,
  };
}

/** 聊天记录、右栏指着的旧票不在手上这一页里时，单取那一张。 */
export function useMissingTickets(read: BoardRead, data: Pick<CoreData, 'tasks' | 'setTasks' | 'olderCursor'>, chat: Pick<Chat, 'state'>, stack: Route['stack']) {
  const { tasks, setTasks, olderCursor } = data;
  const { state } = chat;
  const askedTasks: RefObject<Set<string>> = useRef(new Set<string>());
  useEffect(() => {
    if (olderCursor.current === undefined) return;
    const wanted = [
      ...stack.flatMap(p => p.kind === 'task' ? [p.id] : []),
      ...state.messages.flatMap(m => [m.handoff?.ticket_id, ...(m.report_tickets?.map(r => r.id) ?? []), ...(m.report_about?.map(a => a.id) ?? []), m.about?.kind === 'task' ? m.about.id : undefined]),
      ...Object.values(state.notes).flat().map(n => 'ticket_id' in n ? n.ticket_id : undefined),
    ];
    const have = new Set(tasks.map(t => t.id));
    for (const id of wanted) {
      if (id === undefined || have.has(id) || askedTasks.current.has(id)) continue;
      askedTasks.current.add(id);
      void read(`/api/tasks/${encodeURIComponent(id)}`).then(async response => {
        if (!response.ok) return;
        const { task } = await response.json() as { task: TaskView };
        setTasks(list => addOlder(list, [task]));
      }).catch(() => { askedTasks.current.delete(id); });
    }
  }, [state.messages, state.notes, stack, tasks, read]);
}

/** 打开的线程算「看过」：记下最新事件 id，主流的「有新进展」随之消失。回「每张票看到哪了」。 */
export function useSeenTasks(viewing: readonly (readonly [id: string, latest: number])[]) {
  const [seen, setSeen] = useState<Record<string, number>>(readLocal(SEEN_KEY, {}, isSeen));
  useEffect(() => {
    setSeen(current => {
      const ahead = viewing.filter(([id, latest]) => latest > (current[id] ?? 0));
      if (ahead.length === 0) return current;
      const next = { ...current, ...Object.fromEntries(ahead) }; writeLocal(SEEN_KEY, next); return next;
    });
  }, [viewing.flat().join()]);
  return seen;
}
