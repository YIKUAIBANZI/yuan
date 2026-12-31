import { NotebookPage } from './notebook.tsx';
import { useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { MAIN_CONV, YUAN_LOOK, defaultLook } from '@yuan/shared';
import type { BotView, BrainResponse, ChannelView, ConversationView, InboxItem, Look, MessageAbout, PlanView, PulseView, ScheduleView, SuggestionView, TaskView, TextName, ThreadView, WaitView, WorkerEvent, WorkerView } from '@yuan/shared';
import type { ForgetPreview } from '@yuan/shared/forget';
import { useActivities } from './activities.ts';
import { ActivityList } from './activity-list.tsx';
import { ProfilePane, SubPage, type Profile, type ProfilePage, type ProfileTabs } from './agent-pane.tsx';
import { BOT_TITLES, BotConnectors, BotFolderPage, BotModel, BotProfile, BotSkills, BotWorker } from './bot-pane.tsx';
import { BotRole } from './bot-role.tsx';
import type { Bots } from './bots.ts';
import { channelPage } from './channel-text.ts';
import { DocPage } from './doc-page.tsx';
import { Icon } from './icon.tsx';
import { IntroGroup } from './intro.tsx';
import { KEYS } from './keys.ts';
import { later } from './later.tsx';
import { LookPage } from './look-page.tsx';
import { useYuanLook, type Mood } from './look.tsx';
import { ForgetDetail, MemoryPage } from './memory-pane.tsx';
import { navigate, type NavKind } from './nav.ts';
import { nudgeResize, startResize, type Pane } from './pane-resize.ts';
import type { TaskOps } from './task-panel-actions.ts';
import { PlanPage, cancelPlan, stepNumber } from './plan-page.tsx';
import { PulseDetail } from './pulse-pane.tsx';
import type { Quote } from './quote-body.ts';
import { PANEL_TITLES, PROFILE_TAB_KEY, TABS, isBotPage, pageKey, readProfileTab, rowOf } from './route.ts';
import type { BotPage, Page, Panel, Route } from './route.ts';
import { RunPage } from './run-page.tsx';
import { dayKey } from './schedule-text.ts';
import { BotSchedules, ScheduleDetail, SchedulesPane, botOf, type Schedules } from './schedules-pane.tsx';
import { Segmented } from './segmented.tsx';
import { TextEditor } from './text-editor.tsx';
import { AddTask, TasksPane, type TaskTab } from './tasks-pane.tsx';
import { ThreadBody } from './thread-body.tsx';
import { InboxCard, TaskStrip, command, privilegedCommand, taskText, type BoardRead } from './task-thread.tsx';
import { taskEndedAt, writeLocal, type AvatarState, type Grouped } from './ui-state.ts';
import { useTrap } from './use-trap.ts';
import type { Waiting } from './waiting.ts';
import type { WorkerLabel } from './workers.ts';

const FilePreview = later(() => import('./file-preview.tsx').then(m => m.FilePreview));

// 右栏最窄多宽，对话那边至少留多宽。右栏不设上限：给对话留够就能一直拉宽。
export const WS_MIN = 300;
export const CHAT_MIN = 360;
export const isWidth = (v: unknown): v is number | null => v === null || (typeof v === 'number' && v >= WS_MIN);
/** 上限给对话留够 CHAT_MIN 和右栏两边的外边距；左栏真开着时连它也让出来。 */
const widthOf = (width: number, side: boolean) => `min(${width}px, calc(100vw - ${CHAT_MIN}px - 2 * var(--s2)${side ? ' - var(--side-width)' : ''}))`;
/** 看板根上的右栏宽度；没拖过就不写，默认宽度跟着窗口走。 */
export const widthStyle = (width: number | null, side: boolean) => width === null ? undefined : { '--ws-width': widthOf(width, side) } as CSSProperties;
/** 拖右栏的规矩：往右拖过最窄就收起。 */
const wsPane = (board: RefObject<HTMLElement | null>, set: (width: number) => void, collapse: () => void): Pane => {
  const side = () => board.current?.dataset.side === 'open';
  return {
    prop: '--ws-width', edge: 'left', min: WS_MIN, set, collapse,
    max: () => {
      const b = board.current as HTMLElement;
      const css = getComputedStyle(b);
      const px = (name: string) => parseFloat(css.getPropertyValue(name));
      return b.clientWidth - CHAT_MIN - 2 * px('--s2') - (side() ? px('--side-width') : 0);
    },
    css: w => widthOf(w, side()),
  };
};

/** panel：右栏开着的是哪个面板。bots：在岗的 bot。bot：眼前这条对话是哪个 bot 的（它的旁聊也算），资料页跟着它。pulse：元的每小时一拍，没读到是 null。 */
type Lists = { tasks: TaskView[]; inbox: InboxItem[]; schedules: Schedules; pulse: PulseView | null; forgets: ForgetPreview[]; channels: ChannelView[]; plans: PlanView[]; panel: Panel; bots: BotView[]; bot: string | null };
/** 页面栈里最上面还在的那页：指着的东西已经不在了（任务没了、卡处理完了）就跳过那一层，落到底下还在的那页。
 *  资料页是谁的跟着对话走：在 bot 那边元的几页不算在，回到元那边 bot 的几页不算在；换回去栈还在。
 *  任务面板的总览能进任何一个在岗 bot 的「定时」和「主动」，不看眼前是谁。 */
export function stackTop(stack: Page[], l: Lists): { depth: number; detail: Page | null } {
  const yuan = l.bot === null;
  // 交给 bot 的票没有任务页，它的样子在 bot 那条对话里。
  const found = (p: Page) => p.kind === 'task' ? l.tasks.find(t => t.id === p.id && !t.bot) ?? null
    : p.kind === 'inbox' ? l.inbox.find(i => i.id === p.id && i.status === 'open') ?? null
    : p.kind === 'schedule' ? (Array.isArray(l.schedules) ? l.schedules.find(x => x.id === p.id) ?? null : null)
    : p.kind === 'forget' ? (yuan ? l.forgets.find(x => x.proposal_id === p.id) ?? null : null)
    : p.kind === 'plan' ? l.plans.find(x => x.id === p.id) ?? null
    : p.kind === 'pulse' ? l.pulse
    : p.kind === 'memory' || p.kind === 'intro' || p.kind === 'look' || p.kind === 'text' ? yuan || null
    : isBotPage(p) ? (l.panel === 'tasks' && (p.kind === 'bot-schedules' || p.kind === 'bot-pulse') ? l.bots.some(b => b.id === p.id) : p.id === l.bot) || null
    : true;
  const depth = stack.findLastIndex(p => found(p) !== null);
  return { depth, detail: depth < 0 ? null : stack[depth] as Page };
}

// 换完页等一帧才落焦点；从点下去到落下之间主人按了 ⌘K，就作废这一下，不把焦点从搜索框抢回右栏。
// 换页过渡的回调也晚一拍才跑，那时帧还没约上、没得取消，所以按号认：约的时候号已经变了就不约。
// 机器忙时这一帧会来得晚，主人已经点进输入框打字了，也不抢：抢走会让编辑器失焦存盘。
let landing = 0;
let landingTurn = 0;
let waitingRow: MutationObserver | null = null;
const typingHere = (el: Element | null) => el instanceof HTMLElement && el.closest('.ws-page') !== null && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
export const dropLanding = () => { landingTurn++; cancelAnimationFrame(landing); waitingRow?.disconnect(); };
// 每页头一个能停的地方：详情页的返回钮，列表页亮着的页签。
const PAGE_HEAD = '.ws-page .thread-head .icon-btn, .ws-page .ws-tabs [data-on]';
/** 焦点落到 row；那一行要等数据才画出来的（任务详情里的文件），先停在页头，画出来再挪过去，这期间主人动过就算了。 */
function landOn(row: string | null) {
  const page = document.querySelector<HTMLElement>('.ws-page');
  if (!page || typingHere(document.activeElement)) return;
  const find = () => row === null ? null : page.querySelector<HTMLElement>(row);
  const head = document.querySelector<HTMLElement>(PAGE_HEAD);
  const at = find() ?? head;
  at?.focus({ preventScroll: true });
  if (row === null || at !== head) return;
  waitingRow = new MutationObserver(() => {
    const late = find();
    if (late && document.activeElement === head) late.focus({ preventScroll: true });
    if (late || document.activeElement !== head) waitingRow?.disconnect();
  });
  waitingRow.observe(page, { childList: true, subtree: true });
}

/** 右栏的换页：推一页、退一页、换面板、开合。 */
export function workspaceNav({ route, setRoute, open, setOpen, depth, detail }: {
  route: Route; setRoute: (next: Route) => void; open: boolean; setOpen: (open: boolean) => void; depth: number; detail: Page | null;
}) {
  /** 右栏去哪一页。右栏收着就先展开，不做换页动画。row 是退回来时焦点还给哪一行。 */
  const show = (next: Route, kind: NavKind, row: string | null = null) => {
    dropLanding();
    const turn = landingTurn;
    const land = () => { setRoute(next); if (kind !== 'tab' && turn === landingTurn) landing = requestAnimationFrame(() => landOn(row)); };
    if (open) navigate(kind, land);
    else { land(); setOpen(true); }
  };
  const kept = route.stack.slice(0, depth + 1);
  /** 往右栏推一页：同一个面板开着就叠上去，否则从这一页起头。 */
  const push = (page: Page, panel: Panel = route.panel) => {
    const base = open && panel === route.panel ? kept : [];
    // 同一页不叠第二层：就在眼前的不动，压在底下的退回到它。
    const at = base.findIndex(p => pageKey(p) === pageKey(page));
    if (at >= 0) { const from = base[at + 1]; if (from) show({ panel, tab: route.tab, stack: base.slice(0, at + 1) }, 'pop', rowOf(from)); return; }
    // 文件换文件不叠层，返回直接回到打开它的那页。
    const under = page.kind === 'file' && base.at(-1)?.kind === 'file' ? base.slice(0, -1) : base;
    show({ panel, tab: route.tab, stack: [...under, page] }, 'push');
  };
  return {
    push,
    back: () => { if (detail !== null) show({ ...route, stack: route.stack.slice(0, depth) }, 'pop', rowOf(detail)); },
    /** 顶栏两个钮：点开着的那个就收起，点另一个就换过去。 */
    toggle: (panel: Panel) => {
      if (open && route.panel === panel) { setOpen(false); return; }
      show({ panel, tab: route.tab, stack: route.panel === panel ? route.stack : [] }, 'tab');
    },
    /** 换到某个面板的列表页；已经开着也不收。 */
    showPanel: (panel: Panel) => { show({ panel, tab: route.tab, stack: [] }, 'tab'); },
    setTab: (tab: TaskTab) => { show({ panel: 'tasks', tab, stack: [] }, 'tab'); },
    openTask: (id: string) => { push({ kind: 'task', id }, 'tasks'); },
    openFile: (id: string) => { push({ kind: 'file', id }); },
    openProfile: (page: ProfilePage) => { push({ kind: page }); },
    openBotPage: (page: BotPage, id: string) => { push({ kind: page, id }); },
    openText: (name: TextName) => { push({ kind: 'text', name }); },
  };
}
export type WorkspaceNav = ReturnType<typeof workspaceNav>;

/** 右栏：可拖宽的浮卡，里面是当前面板的列表页，或者页面栈顶上那一页。 */
export function Workspace({ open, route, detail, width, setWidth, boardRef, onClose, nav, read, changed, lists, bots, workers, workerLabel, brain, threads, turns, grouped, waiting, eventsOf, fresh, incomplete, suggestions,
  name, timezone, avatar, botMood, profile, introStamp, previewId, taskConvs, act, older }: {
  open: boolean; route: Route; detail: Page | null; width: number | null; setWidth: (width: number | null) => void;
  boardRef: RefObject<HTMLElement | null>; onClose: () => void; nav: WorkspaceNav;
  read: BoardRead; changed: () => void;
  /** 还有更早结束的任务时，取下一页。 */
  older: (() => void) | null;
  lists: Lists; bots: Bots; workers: WorkerView[]; brain: BrainResponse | null; threads: ThreadView[]; turns: number; grouped: Grouped; waiting: Waiting; eventsOf: (task: TaskView) => WorkerEvent[];
  workerLabel: WorkerLabel;
  fresh: (task: TaskView) => boolean; incomplete: boolean;
  /** 元想的「接下来可以做」：没有页面可推，不进 Lists。 */
  suggestions: SuggestionView[];
  name: string; /** core 的时区。 */ timezone: string; avatar: AvatarState; /** 眼前这个 bot 的脸。 */ botMood: Mood; profile: Profile;
  /** 「读来的」重读的戳：初识有了变化、设置变了（邮箱连上）都会变。 */
  introStamp: string; previewId: string | null;
  /** 任务栏里添加、还没做完的任务（带任务标记的旁聊）。 */
  taskConvs: ConversationView[];
  act: {
    /** conv：bot 的定时说给 bot 那条对话；不给是元的主线。 */
    say: (about: MessageAbout, text: string, conv?: string, files?: File[]) => void; rename: (next: string) => unknown; setLook: (next: Look) => Promise<unknown>;
    /** 切到那条对话，输入框里替主人起个头。 */
    beginIn: (conv: string, head: string) => void;
    jumpTo: (id: string, conv?: string) => void; openSettings: (section?: string, page?: string) => void;
    mergeSchedule: (view: ScheduleView) => void; mergePulse: (view: PulseView) => void; removeSchedule: (id: string) => void; refreshInbox: () => Promise<void>;
    forgotten: () => void;
    takeSuggestion: (suggestion: SuggestionView) => void; dropSuggestion: (id: string) => void;
    answer: (wait: WaitView) => void; addTask: (text: string) => Promise<void>;
    openConv: (id: string) => void; archiveConv: (id: string) => void;
  };
}) {
  const { tasks, inbox, schedules, pulse, forgets, plans } = lists;
  const { back, push, openTask, openFile } = nav;
  const yuanLook = useYuanLook();
  const listRef = useRef<HTMLDivElement>(null);
  const listTop = useRef<Record<string, number>>({});
  // 手改档案、偏好存上了，记忆页跟着重读。
  const [memRev, setMemRev] = useState(0);
  const [continueTask, setContinueTask] = useState<string | null>(null);
  // 文件预览里加到对话的引用和评论，按文件存着：换文件、回列表、收右栏都还在，发出去才清。
  const [quotes, setQuotes] = useState<Record<string, Quote[]>>({});
  const [profileTab, setProfileTab] = useState(readProfileTab);
  // bot 表还没读到时资料页先空着，读到了自己补上。
  const bot = lists.bot === null ? null : bots.find(lists.bot);
  const botPending = lists.bot !== null && bot === null;
  const profileConv = bot?.conv ?? MAIN_CONV;
  const activities = useActivities(read, profileConv, open && route.panel === 'profile' && !botPending);
  const tabs: ProfileTabs = {
    tab: profileTab, onTab: tab => navigate('tab', () => { setProfileTab(tab); writeLocal(PROFILE_TAB_KEY, tab); }),
    runs: <ActivityList data={activities} timezone={timezone} onOpen={id => push({ kind: 'run', id })} onReview={() => act.beginIn(profileConv, '复盘一下我标过的活动')} />,
  };
  // 回到列表时恢复它的滚动位置。
  const atList = detail === null;
  const listKey = route.panel === 'profile' ? `profile:${profileConv}:${profileTab}` : `${route.panel}:${route.tab}`;
  useLayoutEffect(() => {
    if (atList && listRef.current) listRef.current.scrollTop = listTop.current[listKey] ?? 0;
  }, [atList, listKey]);

  const pane = wsPane(boardRef, setWidth, onClose);
  const drawerRef = useRef<HTMLElement>(null);
  useTrap(drawerRef, open, true);

  const selectedTask = detail?.kind === 'task' ? tasks.find(t => t.id === detail.id) ?? null : null;
  const selectedItem = detail?.kind === 'inbox' ? inbox.find(i => i.id === detail.id) ?? null : null;
  const selectedSchedule = detail?.kind === 'schedule' && Array.isArray(schedules) ? schedules.find(x => x.id === detail.id) ?? null : null;
  const selectedForget = detail?.kind === 'forget' ? forgets.find(x => x.proposal_id === detail.id) ?? null : null;
  const selectedPlan = detail?.kind === 'plan' ? plans.find(x => x.id === detail.id) ?? null : null;
  const botPage = detail !== null && isBotPage(detail) ? detail.kind : null;
  // 这一页是谁的：从任务面板的总览进来时不一定是眼前这个。
  const pageBot = detail !== null && isBotPage(detail) ? bots.find(detail.id) : null;
  const inTasks = route.panel === 'tasks';
  const under = detail && route.stack[route.stack.indexOf(detail) - 1];
  const callPulse = async (path: string, init: RequestInit) => {
    const r = await read(path, init);
    if (!r.ok) throw new Error((await r.json() as { error?: string }).error ?? `修改失败（${r.status}）`);
    act.mergePulse(await r.json() as PulseView);
  };
  const scheduleBot = selectedSchedule ? botOf(selectedSchedule, bots.list) : null;
  const taskPlan = selectedTask?.plan ? plans.find(x => x.id === selectedTask.plan?.id) ?? null : null;
  const ops: TaskOps = {
    label: workerLabel, open: openTask, say: id => { setContinueTask(id); openTask(id); },
    post: async (path, body = {}) => { const r = await command(read, path, body); changed(); return r; },
    get: async path => { const r = await read(path); const value = await r.json() as { error?: string }; if (!r.ok) throw new Error(value.error ?? `请求被拒绝（${r.status}）`); return value as never; },
  };
  // 今天页只列今天结束的：没看过的在更早那几天里，点就落在「全部」上，不然找不到是哪一件。
  const olderFresh = grouped.ended.some(t => { const at = taskEndedAt(t, eventsOf(t)); return fresh(t) && (at === null || dayKey(at, timezone) < dayKey(Date.now(), timezone)); });
  const tasksPane = (tab: 'today' | 'all') => <TasksPane tab={tab} grouped={grouped} waiting={waiting} plans={plans} older={older} eventsOf={eventsOf} fresh={fresh} incomplete={incomplete} name={name} workerLabel={workerLabel}
    onTask={openTask} onPlan={id => push({ kind: 'plan', id }, 'tasks')} onItem={id => push({ kind: 'inbox', id })}
    onChannel={id => act.openSettings('channels', channelPage(id))} onSkills={() => act.openSettings('skills')}
    taskConvs={taskConvs} onConv={act.openConv} onConvDone={act.archiveConv}
    onAnswer={act.answer} onWait={(id, verb) => command(read, `/api/waits/${id}/${verb}`, {}).finally(act.refreshInbox)}
    onDone={id => privilegedCommand(read, 'accepted', id, `/api/privileged/tasks/${id}/accepted`).then(changed)}
    ops={ops} onStopPlan={id => cancelPlan(read, id)}
    suggestions={suggestions} onTake={act.takeSuggestion} onDrop={act.dropSuggestion} />;

  return <aside ref={drawerRef} className="workspace" id="workspace" aria-label={PANEL_TITLES[route.panel]} data-pane="workspace" inert={!open}>
    <div className="ws-resize" role="separator" aria-orientation="vertical" aria-label="右栏宽度" aria-valuemin={WS_MIN} aria-valuenow={width ?? undefined} tabIndex={0}
      onPointerDown={e => startResize(e, boardRef.current, pane)} onDoubleClick={() => setWidth(null)} onKeyDown={e => nudgeResize(e, pane)} />
    <div className="workspace-inner">
      <div className="ws-page">
        {detail?.kind === 'notebook' && <NotebookPage key={detail.id} id={detail.id} back={back}
          jump={(event,conv)=>{onClose();act.jumpTo(event,conv);}} alarms={()=>nav.setTab('cron')} />}
        {detail?.kind === 'file' && <FilePreview key={detail.id} id={detail.id} read={read} open={open} onBack={back} onSay={(file, text) => act.say({ kind: 'file', id: detail.id, title: file }, text)}
          quotes={quotes[detail.id] ?? []} onQuotes={update => setQuotes(m => ({ ...m, [detail.id]: update(m[detail.id] ?? []) }))} />}
        {detail?.kind === 'task' && selectedTask && <TaskStrip key={selectedTask.id} task={selectedTask} events={eventsOf(selectedTask)} items={grouped.itemsOf(selectedTask.id)} read={read} changed={changed} previewId={previewId} onOpenFile={openFile} workerLabel={workerLabel} focusInput={continueTask === selectedTask.id} onTask={openTask} ops={ops}
          plan={taskPlan ? { id: taskPlan.id, title: taskPlan.title, step: stepNumber(taskPlan, selectedTask.id), onOpen: () => push({ kind: 'plan', id: taskPlan.id }, 'tasks') } : undefined}
          onBack={back} onSay={(text, files) => act.say({ kind: 'task', id: selectedTask.id, title: selectedTask.title }, text, undefined, files)} />}
        {detail?.kind === 'plan' && selectedPlan && <PlanPage key={selectedPlan.id} plan={selectedPlan} name={name} read={read} onBack={back} onTask={openTask} onFile={openFile} workerLabel={workerLabel}
          onSay={text => act.say({ kind: 'plan', id: selectedPlan.id, title: selectedPlan.title }, text)} />}
        {detail && selectedItem && <section className="thread" aria-label="待处理事项">
          <header className="thread-head">
            <button type="button" className="icon-btn" aria-label="返回任务列表" title="返回任务列表" onClick={back}><Icon name="back" /></button>
            <div className="thread-heading"><h2 className="thread-title"><span className="thread-title-text">{taskText(selectedItem.context?.task_title ?? '待处理', selectedItem.context?.task_title ?? '任务')}</span></h2></div>
          </header>
          <ThreadBody><InboxCard key={pageKey(detail)} item={selectedItem} read={read} changed={changed} workerLabel={workerLabel} /></ThreadBody>
        </section>}
        {detail?.kind === 'schedule' && selectedSchedule && <ScheduleDetail key={selectedSchedule.id} schedule={selectedSchedule} bot={scheduleBot} timezone={timezone} read={read} merge={act.mergeSchedule} onBack={back}
          onDeleted={() => { back(); act.removeSchedule(selectedSchedule.id); }}
          onJump={id => act.jumpTo(id, scheduleBot?.conv)} onSay={text => act.say({ kind: 'schedule', id: selectedSchedule.id, title: selectedSchedule.name }, text, scheduleBot?.conv)} />}
        {detail?.kind === 'run' && <RunPage key={detail.id} id={detail.id} seed={typeof activities.pages === 'object' ? activities.pages.items.find(i => i.id === detail.id) ?? null : null}
          read={read} timezone={timezone} hasTask={id => tasks.some(t => t.id === id)} onBack={back} onFile={openFile} onMarked={activities.reload}
          onTask={id => { if (tasks.find(t => t.id === id)?.bot) openTask(id); else push({ kind: 'task', id }); }} onJump={act.jumpTo} />}
        {detail?.kind === 'pulse' && pulse && <PulseDetail pulse={pulse} bot={null} backLabel="返回定时" timezone={timezone} onBack={back} onTask={openTask}
          onEnable={enabled => callPulse('/api/pulse', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled }) })}
          onLook={() => callPulse('/api/pulse/run', { method: 'POST' })}
          onJump={id => act.jumpTo(id)} onSay={text => act.say({ kind: 'pulse', id: 'pulse', title: '每小时检查' }, text)} />}
        {detail?.kind === 'forget' && selectedForget && <ForgetDetail key={selectedForget.proposal_id} preview={selectedForget} read={read} onBack={back} onDone={act.forgotten} />}
        {detail?.kind === 'text' && <TextEditor key={detail.name} name={detail.name} read={read} onBack={back} />}
        {detail?.kind === 'memory' && <MemoryPage read={read} stamp={`${turns}:${memRev}`} introStamp={introStamp} threads={threads} forgets={forgets} onBack={back} onJump={act.jumpTo}
          onForget={id => push({ kind: 'forget', id })} onIntro={() => push({ kind: 'intro' })} onSaved={() => setMemRev(n => n + 1)} />}
        {detail?.kind === 'intro' && <DocPage title="导入信息" className="intro-page" backLabel="返回记忆" onBack={back}>
          <IntroGroup read={read} stamp={introStamp} onTask={openTask} onConnect={server => act.openSettings('connectors', server)} />
        </DocPage>}
        {detail?.kind === 'look' && <SubPage title="头像" onBack={back}><LookPage base={YUAN_LOOK} look={yuanLook} read={read} onPick={act.setLook} /></SubPage>}
        {botPage === 'bot-role' && bot && <BotRole key={bot.id} bot={bot} bots={bots} onBack={back} />}
        {botPage === 'bot-pulse' && pageBot && <PulseDetail key={pageBot.id} pulse={pageBot.pulse} bot={pageBot} backLabel={inTasks || under?.kind === 'bot-schedules' ? '返回定时' : '返回资料'} timezone={timezone} onBack={back} onTask={openTask}
          onEnable={enabled => bots.patch(pageBot.id, { pulse: enabled })} onLook={() => bots.pulseNow(pageBot.id)}
          onJump={id => act.jumpTo(id, pageBot.conv)} onSay={text => act.say({ kind: 'pulse', id: pageBot.id, title: '每日检查' }, text, pageBot.conv)} />}
        {botPage === 'bot-schedules' && pageBot && <SubPage title={inTasks ? `${pageBot.name} · ${BOT_TITLES[botPage]}` : BOT_TITLES[botPage]} backLabel={inTasks ? '返回定时' : undefined} onBack={back}>
          <BotSchedules bot={pageBot} schedules={schedules} timezone={timezone} onOpen={id => push({ kind: 'schedule', id })}
            onPulse={() => push({ kind: 'bot-pulse', id: pageBot.id })} onAdd={() => act.beginIn(pageBot.conv, '帮我定时：')} />
        </SubPage>}
        {botPage && !['bot-role', 'bot-pulse', 'bot-schedules'].includes(botPage) && bot && <SubPage title={BOT_TITLES[botPage]} onBack={back}>
          {botPage === 'bot-skills' && <BotSkills key={bot.id} bot={bot} bots={bots} read={read} />}
          {botPage === 'bot-mcp' && <BotConnectors key={bot.id} bot={bot} bots={bots} read={read} onConnect={() => act.openSettings('connectors')} />}
          {botPage === 'bot-look' && <LookPage key={bot.id} base={defaultLook(bot.name)} look={bot.look ?? defaultLook(bot.name)} read={read} onPick={look => bots.patch(bot.id, { look })} />}
          {botPage === 'bot-worker' && <BotWorker bot={bot} bots={bots} workers={workers} workerLabel={workerLabel} />}
          {botPage === 'bot-folder' && <BotFolderPage key={bot.id} bot={bot} bots={bots} read={read} />}
          {botPage === 'bot-model' && brain && <BotModel bot={bot} bots={bots} brain={brain} />}
        </SubPage>}
        {detail === null && <>
          <header className="ws-head" data-drag="">
            <h2 className="ws-title">{PANEL_TITLES[route.panel]}</h2>
          </header>
          {route.panel === 'tasks' && <Segmented className="ws-tabs" options={TABS} value={route.tab} onChange={nav.setTab} label="任务范围" dots={olderFresh ? ['all'] : []} />}
          <div className="ws-scroll" ref={listRef} onScroll={() => { listTop.current[listKey] = listRef.current?.scrollTop ?? 0; }}>
            {route.panel === 'tasks' && route.tab !== 'cron' && tasksPane(route.tab)}
            {route.panel === 'tasks' && route.tab === 'cron' && <SchedulesPane schedules={schedules} bots={bots.list} pulse={pulse} timezone={timezone}
              onOpen={id => push({ kind: 'schedule', id })} onPulse={() => push({ kind: 'pulse' })} onBot={id => push({ kind: 'bot-schedules', id })} />}
            {route.panel === 'profile' && lists.bot === null && <ProfilePane key="yuan" name={name} avatar={avatar} data={profile} forgets={forgets.length} tabs={tabs}
              onText={nav.openText} onPage={nav.openProfile} onRename={act.rename} />}
            {route.panel === 'profile' && bot && <BotProfile key={bot.id} bot={bot} mood={botMood} bots={bots} brain={brain} tabs={tabs} schedules={Array.isArray(schedules) ? schedules.filter(x => x.conv === bot.conv).map(x => x.name) : null} read={read} onPage={page => nav.openBotPage(page, bot.id)} workerLabel={workerLabel} />}
          </div>
          {route.panel === 'tasks' && route.tab !== 'cron' && <AddTask onAdd={act.addTask} />}
        </>}
      </div>
      {/* 列表页、详情页共用一个关闭钮：不跟着换页滑，位置永远在右上角。 */}
      <button type="button" className="icon-btn ws-close" aria-label="收起右栏" title={`收起右栏（${KEYS.workspace}）`} onClick={onClose}><Icon name="close" /></button>
    </div>
  </aside>;
}
