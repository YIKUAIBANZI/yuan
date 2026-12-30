import { taskPanelUpdated } from './task-panel-events.ts';
import { activitiesChanged } from './activities.ts';
import { useEffect, useRef } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import { MAIN_CONV } from '@yuan/shared';
import type { ActivityStreamEvent, AgentFile, AgentStatus, AgentStep, ChannelView, ChannelsResponse, ChatDelta, ChatDone, ChatSysLine, MessagesResponse, PlanView, PulseView, ScheduleView, SuggestionView, SuggestionsResponse, TaskView, WorkerEvent, WorkerEventsResponse } from '@yuan/shared';
import type { Boot } from './boot.ts';
import type { Action } from './chat-state.ts';
import { mergeEvents, type EventStore } from './event-state.ts';
import type { Schedules } from './schedules-pane.tsx';
import { mergeTask } from './task-state.ts';
import { synced } from './synced.ts';
import { MAIN_THREAD } from './thread-state.ts';
import type { BoardRead } from './task-thread.tsx';
import { planFinished, taskFinished } from './ui-state.ts';

export const RECONNECT_DELAY_MS = 2000;
// 重连后 core 会补发断线期间的事件；这段时间里结束的任务是旧事，不放里程碑。
export const REPLAY_QUIET_MS = 1000;
// core 每 15 秒发一次 heartbeat 事件；超过两拍半没见任何帧就判半开假死，主动拆流重建。
export const HEARTBEAT_TIMEOUT_MS = 35_000;
export const BACKOFF_BASE_MS = 500;
export const BACKOFF_MAX_MS = 5000;

/** 带抖动的指数退避：首拍很快重连，连败时拉长到上限，避免本地端口被死循环狂刷。 */
export function reconnectDelay(attempt: number, random = Math.random): number {
  const cap = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(attempt, 6));
  return Math.round(cap * (0.5 + random() * 0.5));
}

type ShellCoreHandler = { postMessage: (msg: 'down' | 'up') => void };
function notifyShell(state: 'down' | 'up'): void {
  const webkit = (globalThis as { webkit?: { messageHandlers?: { core?: ShellCoreHandler } } }).webkit;
  webkit?.messageHandlers?.core?.postMessage(state);
}

type Setter<T> = Dispatch<SetStateAction<T>>;
export type StreamSinks = {
  dispatch: Dispatch<Action>;
  /** 已经在眼前的消息：流着出来的回复落定时不再做入场。 */
  known: RefObject<Set<string> | null>;
  setConnected: Setter<boolean>; setTasks: Setter<TaskView[]>; setPlans: Setter<PlanView[]>;
  setWorkerEvents: Setter<EventStore>; setEventsIncomplete: Setter<boolean>;
  setAgent: Setter<AgentStatus | null>; setChannels: Setter<ChannelView[]>; setSchedules: Setter<Schedules>;
  setSuggestions: Setter<SuggestionView[]>;
  /** 后台每小时一拍；没读到是 null。 */
  setPulse: Setter<PulseView | null>;
  setTurns: Setter<number>; setSettingsRev: Setter<number>;
  /** 初识（读来的）变了一次加一：记忆页那一组据此重读。 */
  setIntroRev: Setter<number>;
  /** 眼前已有的任务和清单：拿来和新到的比，认出「刚做完」。 */
  shown: RefObject<{ tasks: TaskView[]; plans: PlanView[]; forgets: number }>;
  /** 首屏那一次合着要的；看板单测里没有。 */
  boot: Boot | null;
  /** 只读缺的那一段消息。 */
  catchUp: (reactionTo?: string) => Promise<MessagesResponse | null>;
  /** 实时看到一单做完或一份清单走完。 */
  onMilestone: () => void;
  /** 眼前这条刚收尾的那句话里元开了条旁聊：实时看到时切过去。 */
  onOpened: (conv: string) => void;
  refresh: (afterReconnect?: boolean) => Promise<MessagesResponse | null>;
  refreshMeta: () => Promise<void>;
  refreshTasks: (signal?: AbortSignal) => Promise<number | null>;
  refreshInbox: () => Promise<void>; refreshThreads: () => Promise<void>; refreshForgets: () => Promise<void>;
  refreshBrain: () => void; refreshWorkers: () => void; refreshConversations: () => Promise<void>; refreshBots: () => void;
  /** 眼前是哪条对话：别的对话的字和步骤不进中间那一栏，只让左栏重读。 */
  conv: RefObject<string>;
};

/** 看板唯一的 SSE：连上就把各份快照重拉一遍、按 REST 游标对账工人事件；断了自己重建，带上最后一个事件 id。 */
export function useStream(read: BoardRead, sinks: StreamSinks) {
  const { dispatch, known, setConnected, setTasks, setPlans, setWorkerEvents, setEventsIncomplete, setAgent, setChannels, setSchedules, setSuggestions, setPulse, setTurns, setSettingsRev, setIntroRev, shown, onMilestone, onOpened,
    refresh, refreshMeta, refreshTasks, refreshInbox, refreshThreads, refreshForgets, refreshBrain, refreshWorkers, refreshConversations, refreshBots, conv, boot, catchUp } = sinks;
  const lastEventIdRef = useRef('');
  const confirmedRef = useRef<number | null>(null);
  useEffect(() => {
    let source: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let statusTimer: ReturnType<typeof setTimeout> | undefined;
    let messagesTimer: ReturnType<typeof setTimeout> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let recovery: AbortController | undefined;
    let statusRecovery: AbortController | undefined;
    let generation = 0;
    let attempt = 0;
    let liveConnected = false;
    let statusSynced = false;
    let stopped = false;
    const agent = synced(setAgent);
    const channels = synced(setChannels);
    const schedules = synced(setSchedules);
    const pulse = synced(setPulse);
    const suggestions = synced(setSuggestions);
    const readSchedules = () => { void schedules.pull(async () => { const r = await read('/api/schedules'); return r.ok ? (await r.json() as { schedules: ScheduleView[] }).schedules : 'failed'; }); };
    let opened = false;
    let quietUntil = 0;
    const clearTimers = () => {
      clearTimeout(timer); clearTimeout(retryTimer); clearTimeout(statusTimer); clearTimeout(messagesTimer); clearTimeout(watchdog);
      recovery?.abort(); statusRecovery?.abort();
    };
    const scheduleReconnect = () => {
      if (stopped) return;
      clearTimeout(timer);
      timer = setTimeout(connect, reconnectDelay(attempt++));
    };
    const drop = (checkSession: boolean) => {
      liveConnected = false;
      setConnected(false);
      ++generation;
      recovery?.abort(); statusRecovery?.abort();
      clearTimeout(retryTimer); clearTimeout(statusTimer); clearTimeout(messagesTimer); clearTimeout(watchdog);
      source?.close(); source = null;
      notifyShell('down');
      // EventSource 看不到状态码，401 只能另问一次，否则会一直刷 401。
      if (checkSession) void read('/api/session').catch(() => { /* 连不上时继续重连。 */ });
      scheduleReconnect();
    };
    const armWatchdog = (current: EventSource) => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => { if (!stopped && source === current) drop(true); }, HEARTBEAT_TIMEOUT_MS);
    };
    const connect = () => {
      if (stopped) return;
      clearTimeout(timer);
      source?.close();
      const query = lastEventIdRef.current ? `?last_event_id=${encodeURIComponent(lastEventIdRef.current)}` : '';
      const current = new EventSource(`/api/stream${query}`);
      source = current;
      armWatchdog(current);
      current.onopen = () => {
        if (stopped || source !== current) return;
        attempt = 0;
        liveConnected = true;
        statusSynced = false;
        armWatchdog(current);
        notifyShell('up');
        if (lastEventIdRef.current) quietUntil = Date.now() + REPLAY_QUIET_MS;
        setConnected(true);
        if (opened) boot?.end(); else boot?.load(read);
        void refreshMeta();
        void refreshInbox();
        void refreshThreads();
        void refreshForgets();
        refreshBrain();
        refreshWorkers();
        void refreshConversations();
        refreshBots();
        void channels.pull(async () => { const r = await read('/api/channels'); return r.ok ? (await r.json() as ChannelsResponse).channels : null; });
        readSchedules();
        void pulse.pull(async () => { const r = await read('/api/pulse'); return r.ok ? await r.json() as PulseView : null; });
        setIntroRev(n => n + 1);
        void suggestions.pull(async () => { const r = await read('/api/suggestions'); return r.ok ? (await r.json() as SuggestionsResponse).suggestions : null; });
        taskPanelUpdated();
        activitiesChanged('unknown');
        const again = opened;
        opened = true;
        const epoch = ++generation;
        recovery?.abort(); statusRecovery?.abort(); clearTimeout(retryTimer); clearTimeout(statusTimer); clearTimeout(messagesTimer);
        const active = () => !stopped && source === current && generation === epoch && current.readyState === EventSource.OPEN;
        // 断线时没收尾的半截回复只有这份快照清得掉：没读到就接着读。中途换了对话不算，那边自己会读。
        const readMessages = async () => {
          const asked = conv.current;
          if (await refresh(again) === null && active() && asked === conv.current) messagesTimer = setTimeout(() => { void readMessages(); }, RECONNECT_DELAY_MS);
        };
        void readMessages();
        // 头像要靠 /api/agent/status 才知道空闲还是在跑：单次拉取失败必须纳入对账重试，不能永久卡在连接中。
        const reconcileStatus = async () => {
          if (!active() || statusSynced) return;
          const controller = new AbortController(); statusRecovery = controller;
          try {
            await agent.pull(async () => {
              const r = await read('/api/agent/status', { signal: controller.signal });
              if (!active()) return null;
              if (!r.ok) throw new Error('状态快照拉取失败');
              statusSynced = true;
              return await r.json() as AgentStatus;
            });
          } catch {
            if (!active() || statusSynced) return;
            statusTimer = setTimeout(() => { void reconcileStatus(); }, RECONNECT_DELAY_MS);
          }
        };
        const reconcile = async () => {
          if (!active()) return;
          const controller = new AbortController(); recovery = controller;
          try {
            const cursor = await refreshTasks(controller.signal);
            if (!active()) return;
            if (cursor === null) throw new Error('任务快照拉取失败');
            if (confirmedRef.current === null) {
              // 初始快照之前的事件是历史；此后对账游标只由 REST 推进。
              confirmedRef.current = cursor;
            } else {
              let after = confirmedRef.current;
              while (true) {
                const response = await read(`/api/worker-events?after=${after}`, { signal: controller.signal });
                if (!response.ok) throw new Error('事件对账失败');
                const page = await response.json() as WorkerEventsResponse;
                if (!active()) return;
                setWorkerEvents((store) => mergeEvents(store, page.events));
                // 每个成功页均可确认；失败页绝不当成空页或跳到 SSE 游标。
                confirmedRef.current = page.events.at(-1)?.id ?? after;
                if (page.next_after === null) break;
                after = page.next_after;
              }
            }
            setEventsIncomplete(false);
          } catch {
            if (!active()) return;
            setEventsIncomplete(true);
            retryTimer = setTimeout(() => { void reconcile(); }, RECONNECT_DELAY_MS);
          }
        };
        void reconcileStatus();
        void reconcile();
      };
      current.onerror = () => {
        if (stopped || source !== current) return;
        // WKWebView 里断流后可能一直停在 CONNECTING 不再重连：无论 readyState 一律自己拆流并走退避重连。
        drop(true);
      };
      const listen = (type: string, handle: (event: MessageEvent<string>) => void) => {
        current.addEventListener(type, (raw) => {
          if (stopped || source !== current) return;
          attempt = 0;
          armWatchdog(current);
          const event = raw as MessageEvent<string>;
          // 有事发生了：首屏那份可能比它旧。
          if (event.lastEventId) { lastEventIdRef.current = event.lastEventId; boot?.end(); }
          handle(event);
        });
      };
      listen('heartbeat', () => {});
      const here = (of: string | undefined) => (of ?? MAIN_CONV) === conv.current;
      listen('chat.delta', (event) => {
        const delta = JSON.parse(event.data) as ChatDelta;
        if (here(delta.conv)) dispatch({ type: 'delta', delta });
      });
      listen('chat.done', (event) => {
        const done = JSON.parse(event.data) as ChatDone;
        // 这条回复刚才一直在眼前流，落定时不再做一次入场；表情没流过，要弹出来。
        if (here(done.conv)) {
          if (done.event_id !== null && !done.reaction_to) known.current?.add(done.event_id);
          dispatch({ type: 'done', done });
          // 刚收尾那句里元开了旁聊就切过去；重连补发的是旧事，不切。
          const live = done.ok && Date.now() >= quietUntil;
          void catchUp(done.reaction_to).then((snapshot) => {
            if (!live) return;
            const said = snapshot?.messages.find((m) => m.event_id === done.event_id);
            if (said?.type === 'assistant_message' && said.opened) onOpened(said.opened.conv);
          });
        }
        // 任务靠 task.updated 一张张推。线索只有主线以外的回复会动到（左栏对话的线索不进这张表）。
        if (done.thread_id && done.thread_id !== MAIN_THREAD && !done.thread_id.startsWith('thr-cnv-')) void refreshThreads();
        // 等确认的预览按眼下的数据算范围，聊过一轮可能过期；没有预览就不问。
        if (shown.current.forgets > 0) void refreshForgets();
        setTurns((n) => n + 1);
      });
      listen('task-panel.updated', event => taskPanelUpdated(JSON.parse(event.data)));
      listen('task.updated', (event) => {
        const task = JSON.parse(event.data) as TaskView;
        const before = shown.current.tasks.find((t) => t.id === task.id);
        if (Date.now() >= quietUntil && taskFinished(before, task)) onMilestone();
        // 设置里工人行的「手上几件」跟着任务开工、收工变。
        if (before?.status !== task.status) refreshWorkers();
        // 派出去的活收了工，元不一定另起一轮：活动里那一行自己不会来消息。
        if (before?.ticket_status !== task.ticket_status) activitiesChanged('unknown');
        setTasks((list) => mergeTask(list, task));
        // 新开的票带着一条新线索。
        if (!before) void refreshThreads();
        // 交给 bot 的票开工、收工、元补了一句时，那张卡刚落进它的对话：正看着这条就重读。
        if (task.bot && task.bot.conv === conv.current) void catchUp();
      });
      listen('forgets.changed', () => { activitiesChanged('forgotten'); void refreshForgets(); void refreshTasks(); void refreshThreads(); });
      listen('plan.updated', (event) => {
        const plan = JSON.parse(event.data) as PlanView;
        if (Date.now() >= quietUntil && planFinished(shown.current.plans.find((p) => p.id === plan.id), plan)) onMilestone();
        setPlans((list) => list.some((p) => p.id === plan.id) ? list.map((p) => (p.id === plan.id ? plan : p)) : [...list, plan]);
      });
      listen('agent.step', (event) => { const step = JSON.parse(event.data) as AgentStep; if (here(step.conv)) dispatch({ type: 'step', step }); });
      listen('agent.file', (event) => { dispatch({ type: 'file', file: JSON.parse(event.data) as AgentFile }); });
      // 头像和停止钮看的是元主线的状态；别的对话在不在跑看左栏的列表。
      listen('agent.status', (event) => {
        const status = JSON.parse(event.data) as AgentStatus;
        if ((status.conv ?? MAIN_CONV) === MAIN_CONV) { statusSynced = true; clearTimeout(statusTimer); agent.push(status); }
      });
      listen('chat.sys', (event) => { if (conv.current === MAIN_CONV) dispatch({ type: 'sys', line: JSON.parse(event.data) as ChatSysLine }); });
      listen('conversations.changed', () => { void refreshConversations(); });
      // bot 归档、恢复时它的定时跟着从列表里走、回来。
      listen('bots.changed', () => { refreshBots(); readSchedules(); });
      listen('activities.changed', (event) => { activitiesChanged(JSON.parse(event.data) as ActivityStreamEvent['data']); });
      listen('channel.updated', (event) => {
        const view = JSON.parse(event.data) as ChannelView;
        channels.push((list) => list.some((c) => c.id === view.id) ? list.map((c) => (c.id === view.id ? view : c)) : [...list, view]);
      });
      listen('schedule.updated', (event) => {
        const view = JSON.parse(event.data) as ScheduleView;
        schedules.push((list) => Array.isArray(list) ? (list.some((x) => x.id === view.id) ? list.map((x) => (x.id === view.id ? view : x)) : [...list, view]) : list);
      });
      listen('pulse.updated', (event) => { pulse.push(JSON.parse(event.data) as PulseView); });
      listen('intro.updated', () => { setIntroRev(n => n + 1); });
      // 推荐每次换都带整组：重新想过、点了去做、点了不要，一律整组替换。
      listen('suggestions.updated', (event) => { suggestions.push((JSON.parse(event.data) as SuggestionsResponse).suggestions); });
      listen('brain.changed', () => { refreshBrain(); refreshWorkers(); });
      listen('settings.changed', () => { setSettingsRev(n => n + 1); void refreshMeta(); });
      listen('inbox.added', () => { void refreshInbox(); });
      listen('inbox.resolved', () => { void refreshInbox(); });
      listen('worker.event', (event) => {
        const workerEvent = JSON.parse(event.data) as WorkerEvent;
        setWorkerEvents((store) => mergeEvents(store, [workerEvent]));
      });
    };
    const wake = () => {
      if (stopped) return;
      if (!liveConnected) { attempt = 0; connect(); return; }
      const current = source;
      void agent.pull(async () => {
        const r = await read('/api/agent/status').catch(() => null);
        if (stopped || source !== current) return null;
        if (!r?.ok) { drop(true); return null; }
        statusSynced = true; clearTimeout(statusTimer);
        return await r.json() as AgentStatus;
      });
    };
    const onVisible = () => { if (document.visibilityState === 'visible') wake(); };
    const hasWin = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
    const hasDoc = typeof document !== 'undefined' && typeof document.addEventListener === 'function';
    if (hasWin) { window.addEventListener('yuan:wake', wake); window.addEventListener('online', wake); }
    if (hasDoc) document.addEventListener('visibilitychange', onVisible);
    connect();
    return () => {
      stopped = true;
      if (hasWin) { window.removeEventListener('yuan:wake', wake); window.removeEventListener('online', wake); }
      if (hasDoc) document.removeEventListener('visibilitychange', onVisible);
      clearTimers();
      source?.close();
    };
    // 下发器和 setState 都是稳定的；跟原来一样只认这几个读函数。
  }, [read, refresh, refreshMeta, refreshTasks, refreshInbox, refreshThreads, refreshForgets, refreshBrain, refreshWorkers, refreshConversations, refreshBots, boot, catchUp]);
}
