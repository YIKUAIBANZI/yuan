import { Receipt } from './notebook.tsx';
import { Fragment } from 'react';
import type { Dispatch, RefObject } from 'react';
import type { ChatSysLine, ConversationView, FailureAction, InboxItem, MessageAbout, PlanView, ReportTicket, ScheduleView, SettingChangeView, SkillCardState, TaskView, ThreadView, WorkerEvent } from '@yuan/shared';
import { choices } from '@yuan/shared/choices';
import { Cmd } from './cmd.tsx';
import { ChannelMark } from './channel-mark.tsx';
import { AboutTag, Evidence, Outgoing, SideLine, StreamText, TaskLine, Typing } from './chat-parts.tsx';
import { convTitle } from './conversations.ts';
import { noteLine, placeOutbox, placeStream, replyPieces } from './chat-state.ts';
import type { Action, ChatMessage, ChatState, LocalMessage } from './chat-state.ts';
import { ASKING, reportSentence, reportWords, splitReport, titleLead } from './conclusion.ts';
import { BotLine, BotProposalCard } from './bot-proposal.tsx';
import { RoutineCard } from './routine-card.tsx';
import { SkillCardView } from './skill-card.tsx';
import { isRelay, RelayLine } from './relay.tsx';
import { BubbleText } from './bubble-text.tsx';
import type { Bots } from './bots.ts';
import { FileCards } from './file-card.tsx';
import { Icon } from './icon.tsx';
import { BotTaskLine, HandoffCard } from './handoff.tsx';
import { placeSys } from './format.ts';
import { QuotedText } from './quoted-text.tsx';
import { SentFiles } from './msg-files.tsx';
import { MessageMenu, msgBar, reactionChips, type OnReact, type OnReply } from './msg-actions.tsx';
import { PastLine } from './past-line.tsx';
import { liveReports, openChoices, pastRuns, runLabel, runTime, sameAsk } from './past-reports.ts';
import { ReceiptLines, type Receipts } from './receipts.tsx';
import { SettingChanges } from './settings/changes.tsx';
import { StepsLine } from './steps-line.tsx';
import type { BoardRead } from './task-thread.tsx';
import { MAIN_THREAD } from './thread-state.ts';
import type { WorkerLabel } from './workers.ts';
import { statusOf, timeDivider, type Grouped } from './ui-state.ts';

type Props = {
  state: ChatState; dispatch: Dispatch<Action>; name: string; read: BoardRead;
  tasks: TaskView[]; threads: ThreadView[]; grouped: Grouped;
  eventsOf: (task: TaskView) => WorkerEvent[]; fresh: (task: TaskView) => boolean;
  viewingId: string | null; previewId: string | null;
  /** 第一屏的消息不做入场动画，之后新到的才做；arrived 里是做过入场的。 */
  known: RefObject<Set<string> | null>; arrived: RefObject<Set<string>>;
  brainLabel: (id: NonNullable<ChatState['messages'][number]['brain']>) => string | null;
  /** 主人点在元各句上的表情：点了还没等到快照的先照这里画。 */
  reactions: Record<string, string[]>; onReact: OnReact;
  changes: SettingChangeView[]; onUndo: (id: number) => Promise<string | null>; receipts: Receipts;
  onRetry: (item: LocalMessage) => void; onReply: OnReply; onJump: (eventId: string) => void;
  onFile: (id: string) => void; onTask: (id: string) => void; onSteer: (id: string) => void;
  /** 主人那句说的那件事还在就给打开它的办法，不在了给 null（只剩一行字）。 */
  onAbout: (about: MessageAbout) => (() => void) | null;
  /** 元在话里建的 bot：点那一行切到它的对话。 */
  onConv: (id: string) => void;
  /** 元在话里开的旁聊还在不在左栏：在就是按钮，收起了只剩一行字。 */
  convOf: (id: string) => ConversationView | null;
  /** 主线上：任务栏里添加、还没做完的任务，各一张卡，按它最后一句的时间插进来。 */
  taskConvs: ConversationView[];
  /** 元在话里提议的 bot、bot 在话里提议的定时：卡按这里查走到哪，点了也从这里走。 */
  bots: Pick<Bots, 'proposals' | 'approve' | 'reject' | 'routines' | 'addRoutine' | 'tryRoutine' | 'rejectRoutine'>;
  /** 提议的定时加了以后：那一行照这里的名字和时间画，点了打开它。 */
  schedules: ScheduleView[]; onSchedule: (id: string) => void;
  /** 有专岗接力的清单：在建它、改它的那句回话下面挂一行进度。 */
  plans: PlanView[]; onPlan: (id: string) => void; workerLabel: WorkerLabel;
  /** 元照别人写的存的技能：各张卡走到哪；点完重取。 */
  skillCards: SkillCardState[]; onSkill: () => void;
  /** 输入框上方的卡开着的那一张。 */
  asking?: InboxItem | undefined;
  /** 点了元末尾给的一个选项：照输入框发一句一样发出去；to 是明着回哪一句，和手动回复它一样。 */
  onChoice: (text: string, to?: ChatMessage) => void;
  failed: boolean; typing: boolean;
  /** 设置「通用」里的两个开关：回话下面的来源模型、步骤行。 */
  showBrain?: boolean; showSteps?: boolean;
  /** 这条对话没拉到时点「重试」。 */
  onReload: () => void;
  /** 失败之后要去设置里动手的那一页：模型，或用量的上限。 */
  onFix: (page: FailureAction) => void;
};

/** 主对话的一列：不用 hook，Board 每次重画都整列跟着画。 */
export function ChatLog({ state, dispatch, name, read, tasks, threads, grouped, eventsOf, fresh, viewingId, previewId, known, arrived, brainLabel,
  reactions, onReact, changes, onUndo, receipts, onRetry, onReply, onJump, onFile, onTask, onAbout, onSteer, onConv, convOf, taskConvs, plans, onPlan, workerLabel, bots, schedules, onSchedule, skillCards, onSkill, asking, onChoice, failed, typing, showBrain = true, showSteps = true, onReload, onFix }: Props) {
  // 关了就整行不画，在跑的、失败的也一样：在忙看三个点和头像下的小字，这一轮失败和等批准的各有自己的卡。
  const steps = showSteps ? state.steps : {};
  const placed = placeOutbox(state.messages, state.outbox);
  // 元给的选项不进气泡；只挂在整条对话最新的那句元的话下面，主人说了话（或正要发、元又开口）就收起。
  const picks = new Map(state.messages.flatMap(m => m.actor === 'yuan' ? [[m.event_id, choices(m.text)] as const] : []));
  const shown = (m: ChatMessage) => picks.get(m.event_id)?.text ?? m.text;
  const latest = state.messages.findLast(m => !m.reaction_to);
  // 插过话的只看最后一段：前面那段问的，主人已经接过话了。
  const offered = state.live && state.outbox.length === 0 && state.stream === null && latest?.actor === 'yuan' ? choices(latest.text.slice(latest.splits?.at(-1)?.at)).options : [];
  // 接着上一句说同一件事（中间没隔时间）就不再挂一遍。
  const sameAbout = (prev: Pick<ChatMessage, 'about' | 'occurred_at'> | undefined, next: Pick<ChatMessage, 'about' | 'occurred_at'>) =>
    !!prev?.about && !!next.about && prev.about.kind === next.about.kind && prev.about.id === next.about.id && !timeDivider(prev.occurred_at, next.occurred_at);
  const outgoing = (item: LocalMessage, prev: Pick<ChatMessage, 'about' | 'occurred_at'> | undefined) => <Outgoing key={item.localId} item={item} tag={!sameAbout(prev, item)}
    onRetry={() => onRetry(item)}
    onDiscard={() => dispatch({ type: 'discard', localId: item.localId })} />;
  const sysAt = placeSys(state.messages, state.sys);
  const fix = state.failureAction;
  const sysLine = (line: ChatSysLine) => <p key={line.id} className="chat-sys">{line.text}</p>;
  const sideTitle = (id: string) => { const view = convOf(id); return view && convTitle(view); };
  const isNew = (id: string) => { if (known.current !== null && !known.current.has(id)) arrived.current.add(id); return arrived.current.has(id); };
  // 元点在主人某句上的表情：不成一条，挂在那句下面。
  const reactionOn = new Map(state.messages.flatMap(m => m.reaction_to ? [[m.reaction_to, m] as const] : []));
  // 一轮可能落好几条（一句回话、几个表情），步骤、文件、派出的活这些是整轮的，只挂一处：有回话挂回话，只点了表情就挂第一个。
  const homes = new Map<string, ChatMessage>();
  for (const m of state.messages) {
    if (!m.turn_id) continue;
    const held = homes.get(m.turn_id);
    if (!held || (held.reaction_to && !m.reaction_to)) homes.set(m.turn_id, m);
  }
  const isHome = (m: ChatMessage) => !m.turn_id || homes.get(m.turn_id) === m;
  // 元说到一半主人插了话：前面说的摆在那句上面，回复本身（评分、时间、文件）跟着最后一段。
  const loaded = new Set(state.messages.map(m => m.event_id));
  // 交给 bot 的同一件活，元派出、答它、转述结果时各记一次；只在最后那句下面留一行。
  const botLineAt = new Map(state.messages.filter(isHome).flatMap(m => (state.notes[m.event_id] ?? []).flatMap(n => n.kind === 'dispatch_receipt' ? [[n.ticket_id, m.event_id] as const] : [])));
  // 同一条定时提议会跟在好几句话下面（提的那句、先跑一次的那句）；只在最后那句下面画。
  const routineAt = new Map(state.messages.flatMap(m => m.routine_proposal ? [[m.routine_proposal.id, m.event_id] as const] : []));
  // 任务没结束时的中途汇报：还作数的是气泡，过去了的整句折进一行里，不再切开。
  const inForce = liveReports(state.messages, tasks, grouped.pending);
  const choosing = openChoices(state.messages, tasks, state.outbox);
  const isPast = (m: ChatMessage) => m.report_about !== undefined && !inForce.has(m.event_id);
  const cuts = new Map(state.messages.flatMap(m => {
    if (!m.splits || isPast(m)) return [];
    // 切点是原文里的位置：先切再摘选项。
    const pieces = replyPieces(m.text, m.splits, id => loaded.has(id)).map(p => ({ ...p, text: choices(p.text).text }));
    const filled = pieces.flatMap((p, n) => p.text !== '' ? [n] : []);
    return [[m.event_id, { pieces, first: filled[0] ?? pieces.length - 1, home: filled.at(-1) ?? pieces.length - 1 }] as const];
  }));
  const above = new Map<string, [ChatMessage, number][]>();
  for (const message of state.messages) cuts.get(message.event_id)?.pieces.forEach((p, n) => { if (p.before !== null) above.set(p.before, [...(above.get(p.before) ?? []), [message, n]]); });
  const stream = state.live ? state.stream : null;
  const streamAt = stream ? placeStream(stream, state.messages, state.outbox, state.keyByEvent) : [];
  // 说了半句再去跑工具时 typing 已经让位给字了；步骤行又收着，就由三个点说还在忙。
  const quietly = !showSteps && stream !== null && (state.steps[stream.turnId] ?? []).some(s => s.status === 'running');
  // 第一段摆在了某句上面：这一轮的步骤跟着它走，不再挂在末尾。
  const streamLifted = stream !== null && streamAt[0] !== null;
  // 整条流接一次，各段自己切：段多、字多时不用每段都把整条再接一遍。
  const streamText = stream?.chunks.join('') ?? '';
  const streamPart = (n: number) => stream && <Fragment key={`${stream.turnId}:${n}`}>
    {n === 0 && streamLifted && <StepsLine steps={steps[stream.turnId] ?? []} />}
    <StreamText name={name} stream={stream} full={streamText} part={n} />
  </Fragment>;
  const streamAbove = (key: string) => streamAt.flatMap((at, n) => at === key ? [streamPart(n)] : []);
  const reactionsOf = (message: ChatMessage) => reactions[message.event_id] ?? message.reactions ?? [];

  // 任务卡插在它最后一句之后的第一条消息前面；比眼前这段早的不画（翻上去自然会有），比它晚的只在连着最新时摆到最后。
  const cardsBefore = new Map<string, ConversationView[]>();
  const cardsTail: ConversationView[] = [];
  const firstAt = state.messages[0]?.occurred_at;
  for (const c of taskConvs) {
    const at = c.last?.at;
    if (at && state.older && firstAt && at < firstAt) continue;
    const next = at ? state.messages.find(m => m.occurred_at && m.occurred_at > at) : undefined;
    if (next) cardsBefore.set(next.event_id, [...cardsBefore.get(next.event_id) ?? [], c]);
    else if (state.live) cardsTail.push(c);
  }
  const taskCard = (c: ConversationView) => {
    const [tone, word] = c.status === 'running' ? ['run', '进行中'] : c.status === 'failed' ? ['bad', '未完成'] : ['wait', '待处理'];
    return <button key={c.id} type="button" className="chat-task" data-task-conv={c.id} data-tone={tone} onClick={() => onConv(c.id)}>
      <span className="chat-task-head"><Icon name="channels" /><span className="chat-task-title">{c.title}</span><span aria-hidden="true">·</span><span className="chat-task-state">{word}</span></span>
      {c.last && <span className="chat-task-body">{c.last.text}</span>}
    </button>;
  };
  // 汇报的气泡上面一行一张票：票名和它现在走到哪，点了打开那件活。
  const ticketWord = (r: Pick<ReportTicket, 'id'>) => {
    const task = tasks.find(t => t.id === r.id);
    return task ? statusOf(task, grouped.itemsOf(r.id)).text : null;
  };
  // 中途汇报只带票号，票名从手上的任务里取。
  const ticketsOf = (m: ChatMessage): Pick<ReportTicket, 'id' | 'title'>[] => m.report_tickets ?? tasks.filter(t => m.report_about?.some(a => a.id === t.id));
  // 工人先做了再说一声的，改法一直挂在它自己下面，点了算回这一句；别的只挂在最后一句。
  const optionsOf = (m: ChatMessage): string[] => m.report_about?.some(a => a.kind === 'choice') ? choosing.get(m.event_id) ?? [] : m === latest ? offered : [];

  const article = (message: ChatMessage, text: string, report: ReturnType<typeof reportSentence>, said: string[], tag = false) => {
    const mine = message.actor === 'banz';
    const thread = message.thread_id && message.thread_id !== MAIN_THREAD ? threads.find(t => t.id === message.thread_id) : undefined;
    const turn = message.turn_id ?? '';
    const reaction = mine ? reactionOn.get(message.event_id) : undefined;
    const replyTo = message.reply_to;
    const tickets = mine ? [] : ticketsOf(message);
    // 原话和选法都在输入框上方那张卡里了，这里不再说一遍；卡收了就恢复。
    const asked = !mine && sameAsk(message, asking, grouped.itemsOf(asking?.context?.ticket_id ?? ''));
    const options = asked ? [] : optionsOf(message);
    const words = report ? report.text : text;
    const lead = tickets.length === 1 && tickets[0] ? titleLead(words, tickets[0].title) : '';
    const cover = message.report_tickets?.find(r => r.cover)?.cover;
    // data-acts：这句能右键、能挂回应和回复（交接卡也带 data-message-id，但没有这些）。
    return <article id={`message-${message.event_id}`} data-message-id={message.event_id} data-acts="" tabIndex={-1} className={`msg msg-${message.actor}`} data-new={isNew(message.event_id) ? '' : undefined} data-view-turn={!mine && turn ? turn : undefined}
      data-lead={lead || undefined} data-whole={asked ? reportWords(text, titles) : undefined}>
      <span className="visually-hidden">{mine ? '你：' : `${name}：`}</span>
      {!mine && (message.proactive || message.via) && <ChannelMark via={message.via} dir="to" />}
      {tickets.length > 0 && <div className="msg-tickets">{tickets.map(r => {
        // 先做了再说一声的说的是当时那一处，和任务此刻走到哪没关系。
        const word = message.report_about?.some(a => a.kind === 'choice') ? null : ticketWord(r);
        return <button key={r.id} type="button" className="msg-ticket" data-ticket={r.id} onClick={() => onTask(r.id)}>
          <span className="msg-ticket-title">{r.title}</span>{word && <><span aria-hidden="true">·</span><span>{word}</span></>}
        </button>;
      })}</div>}
      {tag && message.about && <AboutTag about={message.about} onOpen={onAbout(message.about)} />}
      <div className="msg-row">
        {mine && (message.attachments?.length || message.folders?.length) ? <SentFiles files={message.attachments ?? []} folders={message.folders ?? []} read={read} openId={previewId} onOpen={onFile} /> : null}
        {mine
          ? message.text !== '' && <p className="msg-text" data-message-text><QuotedText text={message.text} entities={message.entities} {...(replyTo && { onQuote: () => onJump(replyTo) })} /><ChannelMark via={message.channel} dir="from" /></p>
          : <BubbleText text={asked ? ASKING : words.slice(lead.length)} tagged />}
        {msgBar(message, onReply)}
      </div>
      {!mine && reactionChips(message, reactionsOf(message), onReact)}
      {mine && <Receipt event={message.event_id}/>}
      {reaction && <span className="msg-reaction" aria-label={`${name}回应 ${reaction.text}`} data-new={isNew(reaction.event_id) ? '' : undefined}>{reaction.text}</span>}
      {report && said.length > 0 && <ul className="msg-said">{said.map(line => <li key={line}>{line}</li>)}</ul>}
      {report && report.evidence.length > 0 && <Evidence lines={report.evidence} />}
      {cover && <div className="msg-cover"><FileCards files={[cover]} read={read} openId={previewId} onOpen={onFile} /></div>}
      {options.length > 0 && <div className="msg-choices" role="group" aria-label="选一个回">
        {[...new Set(options)].map(o => <button key={o} type="button" className="pill msg-choice" onClick={() => choosing.has(message.event_id) ? onChoice(o, message) : onChoice(o)}>{o}</button>)}
      </div>}
      <div className="msg-meta">
        {showBrain && message.brain && brainLabel(message.brain) && <span className="msg-brain" aria-label="回这句的大脑">{brainLabel(message.brain)}</span>}
        {thread && <span className="msg-thread" aria-label="消息所属线索">{thread.title}</span>}
      </div>
    </article>;
  };
  // 元的汇报句按任务切开换成结论句（和任务行同一个生成器），括号解释进「依据」；不是这个形状的话 report 是 null。
  const titles = tasks.map(t => t.title);
  const reportOf = (m: ChatMessage) => { const { sentence, said } = splitReport(shown(m)); return { report: reportSentence(sentence, titles), said }; };
  // 开好的旁聊、建好的 bot 在这句话下面有小签，步骤行不再说一遍。
  const stepsOf = (message: ChatMessage) => (steps[message.turn_id ?? ''] ?? []).filter(s =>
    s.status !== 'done' || !(s.tool === 'open_side' && message.opened || s.tool === 'create_bot' && message.bot));
  // 切开的回复的第 n 段：第一段带这一轮的步骤，最后一个有字的段是回复本身，别的是普通气泡。
  const piece = (message: ChatMessage, n: number) => {
    const { pieces, first, home } = cuts.get(message.event_id) as NonNullable<ReturnType<typeof cuts.get>>;
    const text = (pieces[n] as { text: string }).text;
    return <Fragment key={`${message.event_id}:${n}`}>
      {n === first && <StepsLine steps={stepsOf(message)} />}
      {n === home ? article(message, text, null, [])
        : text !== '' && <article className="msg msg-yuan" data-part-of={message.event_id} data-new={isNew(message.event_id) ? '' : undefined}>
          <span className="visually-hidden">{name}：</span>
          <div className="msg-row"><BubbleText text={text} tagged /></div>
        </article>}
    </Fragment>;
  };
  const past = pastRuns(state.messages, inForce,
    m => stepsOf(m).length > 0 || sysAt.before.has(m.event_id) || cardsBefore.has(m.event_id),
    m => {
      const turn = m.turn_id ?? '';
      return !!(m.bot ?? m.opened ?? m.bot_proposal ?? m.routine_proposal ?? m.skill_card ?? receipts[turn]) || !!state.files[turn]?.length || !!state.notes[m.event_id]?.length
        || placed.at.has(m.event_id) || plans.some(p => p.turn_id === turn && isRelay(p)) || changes.some(c => c.turn_id === turn);
    });
  const pastLine = (run: ChatMessage[]) => <PastLine {...runLabel(run, tasks)} items={run.map(m => ({
    id: m.event_id, turn: m.turn_id, at: m.occurred_at, text: reportOf(m).report?.text ?? shown(m), reactions: reactionsOf(m), time: m.occurred_at ? runTime(m.occurred_at, run[0]?.occurred_at ?? m.occurred_at) : null,
  }))} />;
  return <>
    {state.unreached && state.messages.length === 0 && <div className="chat-failure" role="alert">
      <p>连接失败</p>
      <button type="button" className="btn" onClick={onReload}>重试</button>
    </div>}
    {state.older && <p className="chat-more" role="status" aria-label="正在读更早的对话"><span className="pulse-ring" aria-hidden="true" /></p>}
    {state.messages.map((message, index) => {
      const previous = state.messages[index - 1];
      const folded = isPast(message);
      const run = past.get(message.event_id);
      // 折在一行里的只在这一行上面隔时间，里面各句自己带着时间。
      const divider = folded && !run ? null : timeDivider(previous?.occurred_at, message.occurred_at);
      const mine = message.actor === 'banz';
      // 元交给 bot 的票和回答：一张卡，不是谁说的话，不评分、不挂文件。
      const handoff = message.handoff;
      const cut = cuts.get(message.event_id);
      // 主人的话、切开的前台回答、交接卡不是汇报。
      const { report, said } = mine || cut || handoff ? { report: null, said: [] } : reportOf(message);
      // core 会把同一句汇报连发两遍；界面上相邻且原文相同的只显示第一条（账本不动）。前一条折起来了就不算显示过。
      const repeated = report !== null && previous && !isPast(previous) && previous.actor === 'yuan' && previous.text === message.text && !state.notes[previous.event_id]?.length;
      const turn = message.turn_id ?? '';
      const home = isHome(message);
      return <Fragment key={state.keyByEvent[message.event_id] ?? message.event_id}>
        {above.get(message.event_id)?.map(([reply, n]) => piece(reply, n))}
        {streamAbove(`m:${message.event_id}`)}
        {sysAt.before.get(message.event_id)?.map(sysLine)}
        {divider && <p className="chat-time">{divider}</p>}
        {!mine && !handoff && !cut && home && <StepsLine steps={stepsOf(message)} />}
        {cardsBefore.get(message.event_id)?.map(taskCard)}
        {/* 旁聊带回来的结论不是一句话，是一行灰字；任务归档带回来的是一张卡，成没成看正文。 */}
        {message.side && (message.side.task
          ? <div id={`message-${message.event_id}`} className="chat-task" data-side-task={message.side.conv}>
            <span className="chat-task-head"><Icon name="channels" /><span className="chat-task-title">{message.side.title}</span><span aria-hidden="true">·</span><span className="chat-task-state">已归档</span></span>
            <span className="chat-task-body">{message.text}</span>
          </div>
          : <p id={`message-${message.event_id}`} className="chat-sys">旁聊「{message.side.title || '新旁聊'}」 {message.text}</p>)}
        {folded ? run && pastLine(run)
          : handoff ? <HandoffCard eventId={message.event_id} handoff={handoff} task={tasks.find(t => t.id === handoff.ticket_id)} items={grouped.itemsOf(handoff.ticket_id)} from={name} fresh={isNew(message.event_id)} />
          : cut ? piece(message, cut.pieces.length - 1)
          : !repeated && !message.reaction_to && !message.side && article(message, shown(message), report, said, !sameAbout(previous, message))}
        {!mine && message.bot && <BotLine bot={message.bot} onOpen={onConv} />}
        {!mine && message.opened && <SideLine opened={message.opened} now={sideTitle(message.opened.conv)} onOpen={onConv} />}
        {!mine && message.bot_proposal && <BotProposalCard proposal={message.bot_proposal} bots={bots} onOpen={onConv} />}
        {!mine && message.routine_proposal && routineAt.get(message.routine_proposal.id) === message.event_id && <RoutineCard proposal={message.routine_proposal} bots={bots} schedules={schedules} onSchedule={onSchedule} />}
        {!mine && message.skill_card && <SkillCardView card={message.skill_card} state={skillCards.find(c => c.id === message.skill_card?.id)?.state ?? 'open'} read={read} onSettled={onSkill} />}
        {!mine && !handoff && home && <FileCards files={state.files[turn] ?? []} read={read} openId={previewId} onOpen={onFile} />}
        {!mine && turn && !message.reaction_to && plans.filter(p => p.turn_id === turn && isRelay(p)).map(p => <RelayLine key={p.id} plan={p} name={name} workerLabel={workerLabel} onOpen={() => onPlan(p.id)} />)}
        {!mine && turn && home && <SettingChanges changes={changes.filter(c => c.turn_id === turn)} onUndo={onUndo} />}
        {!mine && turn && home && receipts[turn] && <ReceiptLines receipts={receipts[turn]} />}
        {home && state.notes[message.event_id]?.map((note) => {
          if (note.kind === 'dispatch_receipt') {
            const task = tasks.find(t => t.id === note.ticket_id);
            if (task?.bot) { const { bot } = task; if (botLineAt.get(task.id) !== message.event_id) return null; return <BotTaskLine key={note.ticket_id} task={task} bot={bot} items={grouped.itemsOf(task.id)} onOpen={() => onTask(task.id)} />; }
            if (task) return <TaskLine key={note.ticket_id} task={task} items={grouped.itemsOf(task.id)} events={eventsOf(task)} fresh={fresh(task)} open={viewingId === task.id} onOpen={() => onTask(task.id)} onSteer={() => onSteer(task.id)} />;
          }
          const line = noteLine(note, tasks);
          return <p key={line.text} className={line.bad ? 'taskline-pending taskline-bad' : 'taskline-pending'}>{line.text}</p>;
        })}
        {state.live && placed.at.get(message.event_id)?.flatMap((item, i, list) => [...streamAbove(`o:${item.localId}`), outgoing(item, i > 0 ? list[i - 1] : message)])}
      </Fragment>;
    })}
    {cardsTail.map(taskCard)}
    {state.live && placed.tail.flatMap((item, i, list) => [...streamAbove(`o:${item.localId}`), outgoing(item, i > 0 ? list[i - 1] : state.messages.at(-1))])}
    {/* 回复要到一轮结束才落账；这一轮还在跑时步骤先挂在末尾。 */}
    {state.live && Object.entries(steps).filter(([turn]) => (state.status === 'running' || turn === stream?.turnId) && !state.messages.some(m => m.turn_id === turn) && !(streamLifted && turn === stream.turnId)).map(([turn, list]) => <StepsLine key={turn} steps={list} />)}
    {sysAt.tail.map(sysLine)}
    {streamAt.flatMap((at, n) => at === null ? [streamPart(n)] : [])}
    {(typing || quietly) && <Typing name={name} />}
    {failed && (
      <div className="chat-failure" role="alert">
        <p>{state.failureText}</p>
        {state.failureHint !== null && <p className="chat-failure-hint">{state.failureHint}</p>}
        {state.failureCommand !== null && <Cmd text={state.failureCommand} />}
        {fix !== null && <button type="button" className="btn btn-primary" onClick={() => onFix(fix)}>{fix === 'usage' ? '调整上限' : '配置模型'}</button>}
      </div>
    )}
    <MessageMenu messages={state.messages} titles={titles} reactionsOf={reactionsOf} onReact={onReact} onReply={onReply} />
  </>;
}
