import { later } from './later.tsx';
import { NotebookProvider } from './notebook.tsx';
import { TaskPanelProvider } from './task-panel.tsx';
import { useEffect, useMemo, useRef, useState } from 'react';
import { MAIN_CONV, type Look, type PanelItem, type TaskView } from '@yuan/shared';
import { useProfile } from './agent-pane.tsx';
import { useSkillInbox } from './settings/skills.tsx';
import { ChatColumn } from './board/chat-column.tsx';
import { useChat, useChatLog } from './board/use-chat.ts';
import { useComposer } from './board/use-composer.ts';
import { useBoardRead, useCoreData, useMissingTickets, useSeenTasks } from './board/use-core-data.ts';
import { HOME, sideRoom, useLayout } from './board/use-layout.ts';
import { useNavigation } from './board/use-navigation.ts';
import { mainLastSaid, setupHint, turnView } from './board/view.ts';
import { Cmd } from './cmd.tsx';
import { DesktopNotices } from './desktop-notices.tsx';
import { ErrorBoundary } from './error-boundary.tsx';
import { eventsOfTask } from './event-state.ts';
import { NewBot } from './new-bot.tsx';
import { NewConversation } from './new-conversation.tsx';
import { Sidebar, sideStyle } from './sidebar.tsx';
import { writingNow } from './task-state.ts';
import { avatarState, convMood, floatState, floatView, groupTasks, latestEventId } from './ui-state.ts';
import { useGate } from './use-gate.ts';
import { useWelcome } from './use-welcome.ts';
import { byUrgency, freshTasks, needsYou, teamOf, waitingItems, waitingOf } from './waiting.ts';
import { Workspace, stackTop, widthStyle } from './workspace.tsx';
import { LooksContext } from './look.tsx';
import { MAC, MachineContext } from './machine.ts';
import { YuanAvatar } from './yuan-avatar.tsx';

const BridgeDesk = later(() => import('./bridge-mail.tsx').then(m => m.BridgeDesk));
const SettingsSheet = later(() => import('./settings/sheet.tsx').then(m => m.SettingsSheet));
// 右栏、设置画崩一次加一，换 key 让它从头画。
const crashes = { workspace: 0, sheet: 0 };

export function App() {
  const { paired, unreachable, open, unpair } = useGate();
  if (paired) return (
    <ErrorBoundary fallback={<main className="gate"><YuanAvatar state="idle" size="xl" animated={false} /><button className="btn" onClick={() => location.reload()}>重新载入</button></main>}>
      <Board onUnpaired={unpair} combined />
    </ErrorBoundary>
  );
  return (
    <main className="gate">
      <YuanAvatar state="idle" size="xl" animated={false} />
      {paired === false && open !== null && <Cmd text={open} />}
      {unreachable && <p className="gate-offline" role="status">无法连接到元，正在重试</p>}
    </main>
  );
}

export function Board({ onUnpaired, combined = false }: {
  onUnpaired: () => void;
  /** 首屏的几份合成一次要。 */
  combined?: boolean;
}) {
  const boardRef = useRef<HTMLElement>(null);
  // 下面这几个 hook 按依赖排：读写口 → 眼前这条对话 → core 的数据（开事件流）→ 滚动 → 版面 → 输入框 → 去哪。
  const { read, boot } = useBoardRead(onUnpaired, combined);
  const chat = useChat(read);
  const data = useCoreData(read, boot, chat);
  const log = useChatLog(read, chat, data.tasks);
  const layout = useLayout({ boardRef, logRef: chat.logRef, pinnedRef: chat.pinnedRef, composerRef: chat.composerRef });
  useMissingTickets(read, data, chat, layout.route.stack);
  const { state, conv, outbox } = chat;
  const { meta, connected, tasks, inbox, plans, schedules, pulse, agent, channels, forgets, workerEvents, brain, workers, convs, bots } = data;
  const { workspaceOpen, route, sideMode, bridge } = layout;

  // 撤了技能要重读资料。
  const [profileRev, setProfileRev] = useState(0);
  const [panelItems, setPanelItems] = useState<PanelItem[]>([]);
  // 资料只有右栏那一页用。
  const profile = useProfile(read, `${data.turns}:${profileRev}`, workspaceOpen && route.panel === 'profile');
  // 技能批了、拒了都会让资料重读（profileRev），一起跟着重取。
  const skillInbox = useSkillInbox(read, `${data.turns}:${data.settingsRev}:${profileRev}`);

  const workerLabels = new Map<string, string>(brain.data?.brains.filter(b => b.custom).map(b => [b.id, b.label]));
  const workerLabel = (id: string) => workerLabels.get(id) ?? id;
  const composer = useComposer({ read, chat, send: log.send, tasks, threads: data.threads, changed: data.changed,
    stamp: `${data.turns}:${data.settingsRev}:${profileRev}:${bots.list.length}:${workers.list.length}:${JSON.stringify([...workerLabels])}` });

  // 眼前这条：元的主线、元的旁聊、直连对话或它的旁聊。引用线索、补给任务、等你卡只在主线上。
  const onMain = conv === MAIN_CONV;
  const convView = onMain ? null : convs.find(conv);
  // bot 的对话和它的旁聊都带着它：头、输入框、资料页跟它走。
  const botOf = convView?.bot ?? null;
  const lists = { tasks, inbox, schedules, pulse, forgets, channels, plans, panel: route.panel, bots: bots.list, bot: botOf?.id ?? null };
  const top = stackTop(route.stack, lists);
  const { detail } = top;
  const go = useNavigation({ read, chat, log, data, composer, layout, convView, top });
  const { nav } = go;

  const name = meta?.name ?? '';
  const timezone = meta?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const looks = useMemo(() => ({ yuan: meta?.look, bots: bots.list }), [meta?.look, bots.list]);
  const turn = turnView({ state, conv, onMain, convView, agent, outbox });
  const grouped = groupTasks(tasks, inbox);
  const eventsOf = (task: TaskView) => eventsOfTask(task, workerEvents);
  const selectedTask = detail?.kind === 'task' ? tasks.find(t => t.id === detail.id) ?? null : null;
  const previewId = detail?.kind === 'file' ? detail.id : null;
  const viewingId = workspaceOpen && detail?.kind === 'task' && selectedTask ? selectedTask.id : null;
  // 清单那一行的点说的是它底下的步骤：点开清单页，这几步就都算看过。
  const viewed = !workspaceOpen ? [] : detail?.kind === 'plan' ? tasks.filter(t => t.plan?.id === detail.id) : selectedTask ? [selectedTask] : [];
  const seen = useSeenTasks(viewed.map(t => [t.id, latestEventId(eventsOf(t))]));
  const freshIds = freshTasks(grouped, plans, panelItems, eventsOf, task => latestEventId(eventsOf(task)) > (seen[task.id] ?? 0));
  const fresh = (task: TaskView) => freshIds.has(task.id);
  const taskConvs = convs.list.filter(c => c.task);
  const waiting = waitingOf({ grouped, taskConvs, channels, skills: skillInbox.count }, panelItems);
  const signals = { waiting: waiting.list.length, fresh: freshIds.size };
  const team = teamOf(grouped, plans, taskConvs, panelItems, eventsOf, workerLabel);
  const float = floatState({ tasks, thinking: onMain && turn.waitingReply });
  const floatShown = floatView(needsYou(waiting.list), agent, float, grouped.running.length);
  const avatar = avatarState({ connected, status: agent, working: onMain ? turn.working : turn.mainBusy, steps: agent?.turn_id ? state.steps[agent.turn_id] ?? [] : [],
    workerWriting: grouped.running.some(t => writingNow(eventsOf(t))), milestone: data.milestone, brain: brain.data });
  // 标签页的标题：有事等你时把那句带上，切到别的标签页也看得见。
  const title = floatShown.state === 'need' ? `${name} · ${floatShown.text}` : name;
  useEffect(() => { document.title = title; }, [title]);
  // 模型页刚连上一家：「还没配置模型」那行跟着收走。没挂着那行就不多问。
  useEffect(() => { if (setupHint(meta) !== null) void data.refreshMeta(); }, [brain.data]);
  // unreached 是 false：这条对话真的拉到了，不是还没拉。
  const welcome = useWelcome(read, onMain && state.unreached === false && state.live && state.messages.length === 0 && outbox.length === 0);
  // 贴着输入框的等你卡：只在元的主线上。核实没过元已在对话里说了，收下、不做了在右栏任务页头上，这里不再压一张。
  const waitingCards = byUrgency((onMain ? waitingItems(waiting.list) : []).filter(i => i.kind !== 'wait' && !i.recovery));
  const listed = workspaceOpen && route.panel === 'tasks' && detail === null && route.tab !== 'cron';

  const setLook = (next: Look) => read('/api/settings/look', { method: 'PUT', body: JSON.stringify(next) })
    .then(r => { if (!r.ok) throw new Error('没换成'); return data.refreshMeta(); });
  const rename = (next: string) => read('/api/settings/name', { method: 'PUT', body: JSON.stringify({ name: next }) })
    .then(r => { if (!r.ok) throw new Error(); return data.refreshMeta(); })
    .catch((e: unknown) => { chat.setError('重命名失败'); throw e; });
  // 左栏拖放没放成时它自己不说话：这里接一句。
  const sideConvs = { ...convs, place: (id: string, pinned: boolean, index: number) => convs.place(id, pinned, index).catch((e: unknown) => { go.warn('没放成'); throw e; }) };

  const bridgeUsed = useRef(false);
  bridgeUsed.current ||= bridge !== null;
  const sheetUsed = useRef(false);
  sheetUsed.current ||= layout.sheetOpen;

  return (<MachineContext value={meta?.machine ?? MAC}><LooksContext value={looks}><TaskPanelProvider read={read} onItems={setPanelItems}>
    <NotebookProvider read={read} turns={data.turns} schedules={schedules} refresh={data.setSchedules} open={id => nav.push({ kind: 'notebook', id }, 'tasks')}>
    <main ref={boardRef} className="board" data-side={sideMode} data-workspace={workspaceOpen ? 'open' : 'closed'} style={{ ...sideStyle(layout.sideWidth), ...widthStyle(layout.wsWidth, sideMode === 'open') }} {...(bridge ? {} : composer.drop.handlers)}>
      <Sidebar mode={sideMode} searchAsk={layout.searchAsk} onToggle={layout.sideToggle}
        avatar={avatar} name={name} last={mainLastSaid(state, onMain, convs.find(MAIN_CONV), tasks.map(t => t.title))} signals={signals} team={team} onTasks={() => nav.showPanel('tasks')}
        resize={{ width: layout.sideWidth, set: layout.setSideWidth, collapse: () => layout.setSideOpen(false), board: boardRef, room: () => sideRoom(boardRef.current, workspaceOpen) }}
        conv={bridge ? 'bridge:' + bridge : conv} onOpen={id => void go.openConv(id)} convs={sideConvs} onSide={go.openSide} onNewConversation={() => layout.setNewConv(true)}
        onBridge={go.openBridge}
        onNewBot={bots.ready ? () => layout.setNewBot(true) : null}
        read={read} brain={brain.data} tasks={tasks} onSearch={() => data.loadOlder(true)} schedules={schedules} threads={data.threads}
        onTask={nav.openTask} onFile={nav.openFile} onSchedule={id => nav.push({ kind: 'schedule', id }, 'tasks')}
        onThread={id => void go.jumpTo(id)} onMessage={(id, to) => void go.jumpTo(id, to)}
        channels={channels} onSettings={layout.openSettingsAt} />
      {bridgeUsed.current && <BridgeDesk read={read} target={bridge} name={name}
        expand={sideMode === 'open' ? null : { onClick: layout.expandSide, onEnter: layout.peekSoon, onLeave: layout.peekCancel }}
        tasks={{ pressed: workspaceOpen && route.panel === 'tasks', signals, onToggle: () => nav.toggle('tasks') }} />}
      <ChatColumn read={read} chat={chat} log={log} data={data} composer={composer} layout={layout} go={go} turn={turn} convView={convView} welcome={welcome}
        head={{ name, avatar, float: floatShown.state, floatText: floatShown.text, signals }}
        logExtras={{ grouped, eventsOf, fresh, viewingId, previewId, taskConvs: onMain ? taskConvs : [], plans, workerLabel, skillCards: skillInbox.cards, onSkill: () => setProfileRev(n => n + 1) }}
        waiting={{ items: waitingCards, total: signals.waiting, listed, workerLabel }} />

      <ErrorBoundary key={`ws-${crashes.workspace}`} fallback={null} onError={() => { crashes.workspace++; layout.setRoute(HOME); }}>
      <Workspace open={workspaceOpen} route={route} detail={detail} width={layout.wsWidth} setWidth={layout.setWsWidth} boardRef={boardRef} onClose={() => layout.setWorkspaceOpen(false)} nav={nav}
        read={read} older={data.olderCursor.current ? () => data.loadOlder() : null} changed={data.changed} lists={lists} bots={bots} workers={workers.list} brain={brain.data} threads={data.threads} turns={data.turns}
        grouped={grouped} waiting={waiting} eventsOf={eventsOf} fresh={fresh} incomplete={data.eventsIncomplete} suggestions={data.suggestions} name={name} timezone={timezone} avatar={avatar} botMood={convView ? convMood(convView) : 'idle'} taskConvs={taskConvs} workerLabel={workerLabel}
        profile={profile} introStamp={`${data.introRev}:${data.settingsRev}`} previewId={previewId} act={{
          say: go.say, beginIn: go.beginIn, rename, setLook, openSettings: layout.openSettings, mergeSchedule: data.mergeSchedule, mergePulse: data.setPulse, refreshInbox: data.refreshInbox, takeSuggestion: go.takeSuggestion, dropSuggestion: go.dropSuggestion,
          removeSchedule: id => data.setSchedules(list => Array.isArray(list) ? list.filter(x => x.id !== id) : list),
          jumpTo: (id, to) => void go.jumpTo(id, to),
          answer: wait => void go.answer(wait), addTask: go.addTask,
          openConv: id => void go.openConv(id), archiveConv: id => convs.archive(id),
          forgotten: () => { void data.refreshForgets(); chat.io.forget(); void log.reloadChat(); data.setTurns(n => n + 1); nav.back(); },
        }} />
      </ErrorBoundary>
      <ErrorBoundary key={`sheet-${crashes.sheet}`} fallback={null} onError={() => { crashes.sheet++; layout.setSheetOpen(false); }}>
      {sheetUsed.current && <SettingsSheet open={layout.sheetOpen} at={layout.settingsAt} onClose={() => layout.setSheetOpen(false)} ctx={{ theme: layout.theme, setTheme: layout.setTheme, color: layout.color, setColor: layout.setColor, showBrain: layout.showBrain, setShowBrain: layout.setShowBrain, showSteps: layout.showSteps, setShowSteps: layout.setShowSteps, read, brain, channels, mergeChannel: data.mergeChannel, profile, onProfileChanged: () => setProfileRev(n => n + 1), stamp: data.settingsRev }} />}
      </ErrorBoundary>
      <NewBot open={layout.newBot} bots={bots} onClose={() => layout.setNewBot(false)} onCreated={view => void convs.refresh().then(() => go.landOn(view.conv))} />
      <NewConversation open={layout.newConv} convs={convs} read={read} onClose={() => layout.setNewConv(false)} onCreated={view => go.landOn(view.id)} />
    </main>
    <DesktopNotices tasks={tasks} inbox={inbox} plans={plans} grouped={grouped} taskConvs={taskConvs} workerLabel={workerLabel} count={signals.waiting} onOpen={go.openNotice} /></NotebookProvider></TaskPanelProvider></LooksContext></MachineContext>
  );
}
