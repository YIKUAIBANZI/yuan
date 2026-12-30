import { isVia, MAIN_CONV } from '@yuan/shared';
import type { CoreEvent, Via } from '@yuan/shared';
import type { Inbound } from '../../ledger/db.ts';
import { Tickets } from '../../ledger/tickets.ts';
import { readArchive } from '../../memory/archive.ts';
import { tellReactions } from '../../feedback/reactions.ts';
import { batchEpisode } from '../../episodes/episodes.ts';
import { activityChanged, openActivity } from '../../activities/record.ts';
import { botOfConv } from '../../bots/store.ts';
import { reportParent, reportWork } from '../../bots/work.ts';
import { convThread, getConv } from '../../conversations/store.ts';
import { replayStates, retireReceipts } from '../replay-tools.ts';
import { sideIntent } from '../intent.ts';
import { StepLog, attachFile, openTurn } from '../turns.ts';
import type { TurnSource } from '../types.ts';
import type { ReplayState, Turn } from './turn.ts';
import { laneOf, type RunState } from './state.ts';
import type { Publisher } from './publish.ts';

export function beginTurn(publisher: Publisher, intents: Set<Promise<void>>, id: string, batch: Inbound[], conv?: string, lane = false): Turn {
  const { state } = publisher;
  const { ledger } = state.options;
  const chats = batch.filter((b) => b.source === 'chat');
  const lastChat = chats.at(-1);
  const via: Via = lastChat ? (isVia(lastChat.via) ? lastChat.via : 'web') : state.proactiveVia(conv);
  // 旁聊的步骤也带上对话号，看板按它分到那一条。
  const emit = conv === undefined ? state.options.emit : (e: CoreEvent) => state.options.emit(e.type === 'agent.step' ? { ...e, data: { ...e.data, conv } } : e);
  const assign = batch.find((b) => b.source === 'assign');
  const source: TurnSource = chats.length ? 'chat' : assign ? 'assign' : batch.some((b) => b.source === 'schedule') ? 'schedule' : batch.some((b) => b.source === 'plan') ? 'plan' : batch.some((b) => b.source === 'opener') ? 'opener' : 'data';
  let release = () => {};
  const ended = new Promise<void>((r) => { release = r; });
  const title = ledger.db.prepare('SELECT title FROM tickets WHERE id=?');
  const episodeId = batchEpisode(ledger, batch);
  const row = conv === undefined ? undefined : getConv(ledger.db, conv);
  const report = batch.find(b=>b.source==='report');
  const ticket = assign?.ticket_id ? new Tickets(ledger).get(assign.ticket_id) : report && reportWork(ledger, report);
  const workId = ticket?.id ?? (report && reportParent(ledger,report.id));
  const reacted = workId ? [] : tellReactions(ledger, conv, () => readArchive(state.options.dataDir, state.options.config.agent.device_id), state.now().toISOString());
  const turn: Turn = { ...(lane && { lane }), id, threadId: batch[0]?.thread_id ?? (conv === undefined ? 'thr-main' : convThread(conv)), via, source,
    ...(conv !== undefined && { conv, seed: row?.seed ?? null, bot: botOfConv(ledger.db, conv) }), ...(row?.task === 1 && { task: row.title }), reacted, scheduleName: batch.find((b) => b.source === 'schedule')?.schedule_name ?? null,
    batch: [...batch], episodeId, consumed: new Set(batch.map((b) => b.id)), files: [], tools: new Map(), askedRecents: new Set(), injectedSkills: new Set(), abort: new AbortController(), ended, release,
    steps: new StepLog(ledger, id, emit, { ticketTitle: (t) => (title.get(t) as { title: string } | undefined)?.title }, () => state.now()),
    ...(workId && { workId }), ...(ticket && { ticket: { id: ticket.id, title: ticket.title }, working: `进行中 · ${ticket.title}` }) };
  ledger.db.transaction(() => {
    openTurn(ledger, { id, via, source, at: state.now().toISOString() });
    ledger.db.prepare('UPDATE turns SET episode_id=?,conv=? WHERE id=?').run(episodeId, conv ?? null, id);
    // 失败的轮等主人再开口才重开：批里有没进过这一轮的话，就是新来的。
    // 从他这次开口起算多久没答：轮号沿用旧话的，时间也沿用的话，刚说的会被当成隔了几个钟头、不再重跑。
    if (chats.some((b) => b.turn_id !== id)) {
      retireReceipts(ledger.db, id);
      ledger.db.prepare('UPDATE turns SET started_at=? WHERE id=?').run(state.now().toISOString(), id);
    }
    // 上次跑时插进来、这次没带上的话（定时、交来的活重跑只带自己）放回去另答，不然收尾会当它答过了。
    ledger.db.prepare('UPDATE inbound SET turn_id=NULL WHERE turn_id=? AND processed=0').run(id);
    const mark = ledger.db.prepare('UPDATE inbound SET turn_id=? WHERE id=?');
    for (const b of batch) mark.run(id, b.id);
    if (ticket?.status === 'open') new Tickets(ledger).setState(ticket.id, 'running', null);
    openActivity(ledger, turn);
  })();
  if (ticket) state.options.taskUpdated?.(ticket.id);
  activityChanged(ledger, state.options.emit, id);
  publisher.flushStop(conv);
  botFiles(state, turn);
  for (const past of replayStates<ReplayState>(ledger.db, id)) {
    if (past.made) turn.made = past.made;
    if (past.proposed) turn.proposed = past.proposed;
    if (past.routine) turn.routine = past.routine;
    if (past.card) turn.card = past.card;
    if (past.opened) turn.opened = past.opened;
    if (turn.ticket && past.asked !== undefined) { turn.ticket.asked = past.asked; if (past.peer) turn.ticket.peer = past.peer; }
    if (past.hand) turn.hand = past.hand;
    turn.files = [...new Set([...turn.files, ...past.files])];
    for (const recent of past.askedRecents) turn.askedRecents.add(recent);
  }
  // 文件可能已挂好、工具回执还没写就中断，账上的文件仍要交付。
  const files = ledger.db.prepare('SELECT path FROM agent_files WHERE turn_id=? ORDER BY rowid').all(id) as { path: string }[];
  turn.files = [...new Set([...turn.files, ...files.map((f) => f.path)])];
  state.turns.set(lane && conv !== undefined ? laneOf(conv) : conv ?? MAIN_CONV, turn);
  if (conv === undefined) { state.status = 'running'; state.failureText = undefined; } else state.failedConvs.delete(conv);
  state.refreshStatus(conv);
  for (const cb of state.startCbs) cb({ turnId: id, source, via, inboundIds: batch.map((b) => b.id) });
  if (source === 'chat') {
    const { dataDir, config, env, runSecurity } = state.options;
    const p = sideIntent({ ledger, dataDir, config, env, ...(runSecurity && { runSecurity }), stopping: state.stopping.signal, now: () => state.now() }, { id, episodeId, batch })
      .finally(() => intents.delete(p));
    intents.add(p);
  }
  return turn;
}
/** 专岗交回的文件跟在元转述的那句后面：记到这一轮上，和元自己附的一样发出去。重试同一轮不重复记。 */
function botFiles(state: RunState, turn: Turn): void {
  const { ledger, emit } = state.options;
  const had = ledger.db.prepare('SELECT 1 FROM agent_files WHERE turn_id=? AND path=?');
  for (const b of turn.batch) if (b.source === 'bot') for (const path of (JSON.parse(b.body) as { files?: string[] }).files ?? []) {
    if (!had.get(turn.id, path)) emit({ type: 'agent.file', data: attachFile(ledger, turn.id, path, state.now().toISOString()) });
    turn.files.push(path);
  }
}
