import { useLayoutEffect } from 'react';
import { MAIN_CONV } from '@yuan/shared';
import { pastedFiles } from '../attach.tsx';
import { PermitCards } from '../brain.tsx';
import { ChatHead } from '../chat-head.tsx';
import { ChatLog } from '../chat-log.tsx';
import { AgentCapsule, Composer } from '../composer.tsx';
import { Icon } from '../icon.tsx';
import { later } from '../later.tsx';
import { useMachine } from '../machine.ts';
import { micShown } from '../speech.ts';
import type { BoardRead } from '../task-thread.tsx';
import type { Signals } from '../signal.tsx';
import { TurnDots } from '../turn-dots.tsx';
import { convHeadStatus, convMood, FLOAT_NAMES, mainHeadStatus, type AvatarState, type FloatState, type HeadStatus } from '../ui-state.ts';
import type { ConversationView, InboxItem } from '@yuan/shared';
import { useWaitingCards, WaitingCard } from '../waiting-card.tsx';
import type { WelcomeAt } from '../use-welcome.ts';
import type { Chat, ChatLogControls } from './use-chat.ts';
import type { ComposerState } from './use-composer.ts';
import type { CoreData } from './use-core-data.ts';
import type { Layout } from './use-layout.ts';
import type { Navigation } from './use-navigation.ts';
import { idleWord, setupHint, type turnView } from './view.ts';
import { convTitle } from '../conversations.ts';

const Welcome = later(() => import('../welcome.tsx').then(m => m.Welcome));
const NO_BRAIN = { chain: [], brains: [] };

/** 对话里每条话、每张卡要看板给的东西；其余的 ChatColumn 自己接。 */
type LogExtras = Pick<Parameters<typeof ChatLog>[0], 'grouped' | 'eventsOf' | 'fresh' | 'viewingId' | 'previewId' | 'taskConvs' | 'plans' | 'workerLabel' | 'skillCards' | 'onSkill'>;

/** 中间那一栏：顶栏、对话、右缘的轮次点、输入区。 */
export function ChatColumn({ read, chat, log, data, composer, layout, go, turn, convView, welcome, head, logExtras, waiting }: {
  read: BoardRead; chat: Chat; log: ChatLogControls; data: CoreData; composer: ComposerState; layout: Layout; go: Navigation;
  turn: ReturnType<typeof turnView>;
  convView: ConversationView | null;
  welcome: WelcomeAt | null;
  /** 顶栏上和左栏、浮标同一套的几样。 */
  head: { name: string; avatar: AvatarState; float: FloatState; floatText: string; signals: Signals };
  logExtras: LogExtras;
  /** 贴着输入框的等你卡。 */
  waiting: Pick<Parameters<typeof WaitingCard>[0], 'total' | 'workerLabel'> & { items: InboxItem[]; listed: boolean };
}) {
  const { state, dispatch, conv, setError, io, outbox, logRef, composerRef, known, arrived } = chat;
  const { brain, agent, connected, meta, tasks, threads, convs, bots } = data;
  const machine = useMachine();
  const { workspaceOpen, route, sideMode, bridge, openSettings, openSettingsAt } = layout;
  const { nav } = go;
  const { reply, steering, files, folders, speech, commands, drop } = composer;
  const { stopping, failed, waitingReply, convBusy, working, typing } = turn;
  const { name, avatar, signals } = head;
  const cards = useWaitingCards(waiting.items, waiting.listed);
  // 卡开着时对话里那句是短的，关了恢复原话：高度变了，眼前那行不动。
  useLayoutEffect(log.hold, [cards.item?.id]);
  // 列表还没读到时停着的旁聊也是 convView === null，是不是主线按对话号认。
  const onMain = conv === MAIN_CONV;
  const agentOf = convView?.agent ?? null;
  const botOf = convView?.bot ?? null;
  const setup = setupHint(meta);
  const headName = convView === null ? name : convTitle(convView);
  const headStatus: HeadStatus = stopping ? { icon: 'stop', text: '停止中' } : convView === null
    ? mainHeadStatus({ connected, status: agent, avatar, brain: meta?.model_configured === false || welcome?.step === 'brain' ? NO_BRAIN : brain.data })
    : convHeadStatus(convView, idleWord(convView), connected);
  // 停着、断着、字已经在往外出的，都不算在等。
  const asking = stopping || !connected || state.stream !== null ? null : convView === null ? (agent?.state === 'think' && agent.brain) || null : convView.brain ?? null;
  const talkTo = agentOf?.label ?? (convView?.kind === 'bot' && botOf ? botOf.name : name);
  // 读屏和悬停读到的那一句，比头像下的小字多带一句具体在做什么。
  const whoLabel = `元的资料，${FLOAT_NAMES[head.float]}${head.floatText ? `，${head.floatText}` : ''}`;

  return (
    <div className="board-chat" data-pane="chat" inert={!!bridge} style={bridge ? { display: 'none' } : undefined}>
      <ChatHead who={onMain ? 'yuan' : agentOf ? { agent: agentOf.label } : convView?.kind === 'bot' && botOf ? { bot: botOf.name } : 'yuan-side'} name={headName}
        state={convView === null ? head.float : convBusy ? 'work' : 'idle'} avatar={avatar} mood={convView ? convMood(convView) : undefined}
        status={headStatus} asking={asking}
        label={convView === null ? whoLabel : `${headName}，${headStatus.text}`}
        profileOpen={workspaceOpen && route.panel === 'profile'} onProfile={() => nav.toggle('profile')}
        expand={sideMode !== 'open' ? { onClick: layout.expandSide, onEnter: layout.peekSoon, onLeave: layout.peekCancel } : null}
        tasks={{ pressed: workspaceOpen && route.panel === 'tasks', signals, onToggle: () => nav.toggle('tasks') }} onWheel={log.onWheel} />
      <div className="chat-log" ref={logRef} onScroll={log.onScroll} onWheel={log.onWheel} role="log" aria-label="对话" tabIndex={0}>
        <div className="chat-column">
        {welcome && <Welcome at={welcome} brain={brain} read={read} drafted={composer.draft !== '' || files.length > 0 || folders.length > 0} onSend={text => log.send(text)} />}
        <ChatLog {...logExtras} state={{ ...state, outbox }} onReload={() => void log.reloadChat()} onFix={page => openSettingsAt(page === 'usage' ? { section: 'usage', item: 'limits' } : { section: 'models' })} dispatch={dispatch} name={name} read={read} tasks={tasks} threads={threads}
          known={known} arrived={arrived} brainLabel={brain.label} reactions={log.reacted} onReact={(message, emoji, on) => void log.react(message, emoji, on)}
          changes={data.settingChanges.changes} onUndo={data.settingChanges.undo} receipts={data.receipts}
          onRetry={item => void io.post(item.conv ?? MAIN_CONV, item.localId, item.text, item.thread_id, item.files, item.folders, item.replyTo, item.about, item.entities)}
          onReply={composer.startReply} onJump={id => void go.jumpTo(id, conv)}
          onFile={nav.openFile} onTask={nav.openTask} onPlan={id => nav.push({ kind: 'plan', id }, 'tasks')} schedules={Array.isArray(data.schedules) ? data.schedules : []} onSchedule={id => nav.push({ kind: 'schedule', id }, 'tasks')} onAbout={go.aboutOpener} onSteer={composer.steerTo} onConv={id => void go.openConv(id)} convOf={convs.find} bots={bots}
          asking={cards.item} onChoice={(text, to) => to ? composer.answer(to, text) : log.send(text)} failed={failed} typing={typing} showBrain={layout.showBrain} showSteps={layout.showSteps} />
        </div>
      </div>

      <TurnDots key={conv} messages={state.messages} logRef={logRef} older={state.older} newer={state.newer}
        load={dir => void log.loadPage(dir)} jump={id => void go.jumpTo(id, conv)} />
      <Composer away={log.away} below={log.below} live={state.live} onLatest={() => void log.toLatest()}
        reply={reply && { who: reply.mine ? '回复自己' : `回复 ${talkTo}`, quote: reply.quote }} onClearReply={() => { composer.setReply(null); composerRef.current?.focus(); }}
        steerTitle={steering ? steering.title : null} onClearSteer={() => { composer.setSteerTarget(null); setError(''); }}
        above={<>
          {agentOf === null && welcome === null && setup !== null && !(failed && state.failureAction === 'models') && <button type="button" className="setup-hint" onClick={() => openSettings('models')}>{setup}<Icon name="chevron" /></button>}
          <PermitCards brain={brain} onTask={nav.openTask} />
          <WaitingCard cards={cards} total={waiting.total} workerLabel={waiting.workerLabel} read={read} changed={data.changed} onMore={() => nav.showPanel('tasks')} />
        </>}
        waiting={waitingReply || state.stream !== null} onSubmit={composer.onSubmit} dropOver={drop.over}
        files={files} folders={folders}
        onRemoveFile={composer.removeFile}
        onRemoveFolder={composer.removeFolder}
        onFiles={added => void composer.addFiles(added)}
        textareaRef={composerRef}
        label={talkTo === '' ? '写消息' : `写给${talkTo}的消息`}
        placeholder={steering ? `补充给「${steering.title}」` : talkTo === '' ? '' : `给${talkTo}发消息`}
        draft={composer.draft} onDraft={value => { composer.setDraft(value); commands.resetDismiss(); }} onSelect={composer.setCursor} onKeyDown={composer.onKeyDown}
        highlights={commands.segments} backdropRef={composer.backdropRef}
        commandMenu={{ open: commands.open, listboxId: commands.listboxId, activeId: commands.activeId, activeIndex: commands.activeIndex, groups: commands.groups, onPick: composer.pickCommand, onHover: commands.hover }}
        ghost={commands.ghost}
        onPaste={(event) => { const pasted = pastedFiles(event); if (pasted.length === 0) return; event.preventDefault(); void composer.addFiles(pasted); }}
        locating={composer.locating} over={composer.over} working={working} onStop={io.stop} mic={micShown(machine)} onMic={speech.toggle} speechState={speech.state} speechPartial={speech.partial} speechAround={speech.around} speechLevelRef={speech.levelRef}
        capsule={agentOf !== null ? <AgentCapsule agent={agentOf} refresh={brain.refreshClaude} onPick={pick => void convs.patch(conv, pick).catch(go.warn)} /> : null}
        error={chat.error} />
    </div>
  );
}
