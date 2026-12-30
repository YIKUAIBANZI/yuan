import { MAIN_CONV } from '@yuan/shared';
import type { AgentFile, AgentStep, ArchiveEvent, MessageEntity, AssistantMessage, BrainId, ChatDelta, ChatDone, ChatSysLine, FailureAction, FolderRef, Handoff, InboundFile, MessageAbout, MessagesResponse, ReplyNote, ReplySplit, ReportAbout, ReportTicket, TaskView, Via, Rating } from '@yuan/shared';

// 聊天栏状态：服务端快照是唯一事实，流式文本和本地发送队列只是快照到来之前的过渡。
export type ChatMessage = Pick<ArchiveEvent, 'event_id' | 'actor' | 'text'> & {thread_id?: string; device_seq?: number; occurred_at?: string; channel?: string; via?: Via; proactive?: boolean; turn_id?: string; brain?: BrainId; feedback?: Rating; attachments?: InboundFile[]; folders?: FolderRef[]; reaction_to?: string; client_id?: string; report_tickets?: ReportTicket[]; report_about?: ReportAbout[]; side?: AssistantMessage['side']; bot?: AssistantMessage['bot']; opened?: AssistantMessage['opened']; bot_proposal?: AssistantMessage['bot_proposal']; routine_proposal?: AssistantMessage['routine_proposal']; skill_card?: AssistantMessage['skill_card']; splits?: ReplySplit[]; handoff?: Handoff; reactions?: string[]; reply_to?: string; about?: MessageAbout; entities?: MessageEntity[]};
export type ChatStatus = MessagesResponse['status'];
export type Snapshot = Omit<MessagesResponse, 'messages'> & { messages: ChatMessage[] };

export type LocalMessage = {
  localId: string;
  text: string;
  state: 'sending' | 'recorded' | 'unconfirmed' | 'rejected';
  eventId?: string;
  thread_id?: string;
  reason?: string;
  /** 这句带的文件；落盘前先照本地的画。 */
  files?: File[];
  folders?: FolderRef[];
  about?: MessageAbout;
  /** 发给哪条对话；主线不带。 */
  conv?: string;
  replyTo?: string;
  entities?: MessageEntity[];
  /** 刷新后没能从本机读回来的附件名。 */
  missing?: string[];
  /** 发出时眼前最后一条的 device_seq：没发成的就排在那条后面，不一直钉在最底下。 */
  after?: number;
};
/** chunks 是整条流按 offset 接起来的字；parts 是主人插话切出的段，每段从 from 起。
 *  landing：说完了，等落盘的这一句（event_id）跟快照到了就换下来；先收掉的话对话会矮一下再撑开，正在看的那段跟着跳。 */
export type Stream = { turnId: string; chunks: string[]; length: number; parts: StreamPart[]; landing?: string };
/** before：core 说这段摆在主人哪句上面（还在出的最后一段没有）。since：这段开始出字时眼前的末尾，之后来的主人的话排在这段下面。 */
export type StreamPart = { from: number; before?: string; since: Since };
type Since = { seq: number; local: string[] };

export type ChatState = {
  messages: ChatMessage[];
  /** 代码生成的回复标注，按 event_id；只来自服务端快照。 */
  notes: Record<string, ReplyNote[]>;
  pending: string[];
  status: ChatStatus;
  failureText: string | null;
  /** 失败之后怎么办的那句，core 给的。 */
  failureHint: string | null;
  failureCommand: string | null;
  /** 失败后能直接去的地方：models 是设置的模型页。 */
  failureAction: FailureAction | null;
  stream: Stream | null;
  /** 各条对话没落定的话都在这里，换对话不清；画的时候按眼前这条挑。 */
  outbox: LocalMessage[];
  /** 正在等停下来的那条对话。 */
  stopping?: string;
  /** 这条对话的消息没拉到。 */
  unreached?: boolean;
  /** 落盘后 event_id 对应的本地 id，让同一个 DOM 节点从淡转实。 */
  keyByEvent: Record<string, string>;
  /** 按 turn_id 分组的步骤、文件；灰字按时间。快照给全量，SSE 逐条补。 */
  steps: Record<string, AgentStep[]>;
  files: Record<string, AgentFile[]>;
  sys: ChatSysLine[];
  /** 眼前这一段是不是连着最新的。跳去看更早的某一句时为假，这时最近的快照只更新状态，不换消息。 */
  live: boolean;
  /** 这一段之前、之后还有没有消息可翻。 */
  older: boolean;
  newer: boolean;
  /** 刚收尾的一轮；reply 是有回复气泡要跟着快照来，synced 是那份快照到了没有。 */
  ended: { turnId: string; reply: boolean; synced: boolean } | null;
};

export const initialState: ChatState = {
  messages: [], notes: {}, pending: [], status: 'idle', failureText: null, failureHint: null, failureCommand: null, failureAction: null, stream: null, outbox: [], keyByEvent: {}, steps: {}, files: {}, sys: [],
  live: true, older: false, newer: false, ended: null,
};

export type Action =
  /** 接在眼前这一段前面或后面的一页；edge 是从哪条（device_seq）往外翻的。 */
  | { type: 'page'; dir: 'older' | 'newer'; edge: number; snapshot: Snapshot }
  /** 整段换掉：跳到某一句周围（window），或回到最新（latest）。 */
  | { type: 'window'; snapshot: Snapshot }
  | { type: 'latest'; snapshot: Snapshot }
  | { type: 'snapshot'; snapshot: Snapshot; afterReconnect?: boolean }
  /** device_seq 在 after 之后的那一段。 */
  | { type: 'tail'; snapshot: Snapshot; after: number }
  | { type: 'delta'; delta: ChatDelta }
  | { type: 'done'; done: ChatDone }
  /** away：发给的不是眼前这条对话。 */
  | { type: 'sendStart'; localId: string; text: string; thread_id?: string; files?: File[]; folders?: FolderRef[]; about?: MessageAbout; conv?: string; replyTo?: string; entities?: MessageEntity[]; away?: boolean }
  | { type: 'restoreFiles'; files: Map<string, File[]> }
  | { type: 'stopStart' | 'stopEnd'; conv: string }
  | { type: 'unreached' }
  | { type: 'sendOk'; localId: string; eventId: string }
  | { type: 'sendFail'; localId: string; state: 'unconfirmed' | 'rejected'; reason?: string }
  | { type: 'discard'; localId: string }
  | { type: 'step'; step: AgentStep }
  | { type: 'file'; file: AgentFile }
  | { type: 'sys'; line: ChatSysLine }
  /** 换了一条对话：眼前的消息全丢掉，等那条的快照。 */
  | { type: 'reset' };

const upsert = <T extends { id: string }>(list: readonly T[], item: T): T[] =>
  list.some((x) => x.id === item.id) ? list.map((x) => (x.id === item.id ? item : x)) : [...list, item];

function applyDelta(stream: Stream | null, { turn_id, offset, text, before }: ChatDelta, since: Since): Stream | null {
  // offset=0 是重试或重放，从头覆盖。
  if (offset === 0 || stream === null || stream.turnId !== turn_id) {
    return offset === 0 ? { turnId: turn_id, chunks: [text], length: text.length, parts: [{ from: 0, since }] } : stream;
  }
  // 有缺口：丢弃，等 chat.done 后由快照补全，不拼出错误的文本。
  if (offset > stream.length) return stream;
  // 主人中途插了话：之前的字到此为一段，摆在那句上面；补发重放的切点已经记过。
  const cut = before !== undefined && !stream.parts.some((part) => part.before === before);
  const parts = cut ? [...stream.parts.slice(0, -1), { ...stream.parts[stream.parts.length - 1] as StreamPart, before }, { from: offset, since }] : stream.parts;
  const fresh = text.slice(stream.length - offset);
  if (fresh === '') return cut ? { ...stream, parts } : stream;
  return { ...stream, parts, chunks: [...stream.chunks, fresh], length: stream.length + fresh.length };
}

/** 快照里带着本地那条的号（client_id 或 event_id）：它已经落盘，让给正式的。 */
function landedOut(state: ChatState, messages: ChatMessage[]): Pick<ChatState, 'outbox' | 'keyByEvent'> {
  const known = new Set(messages.map((message) => message.event_id));
  const landed = new Map(messages.flatMap((m) => m.client_id ? [[m.client_id, m.event_id] as const] : []));
  return {
    outbox: state.outbox.filter((item) => !landed.has(item.localId) && (item.eventId === undefined || !known.has(item.eventId))),
    keyByEvent: { ...state.keyByEvent, ...Object.fromEntries(state.outbox.flatMap((item) => landed.has(item.localId) ? [[landed.get(item.localId) as string, item.localId]] : [])) },
  };
}

/** 这一轮的回话已经落盘、在这一段里：一轮只落一句，之前流的字都在里面了。 */
const replied = (messages: readonly ChatMessage[], turnId: string) => messages.some((m) => m.turn_id === turnId && !m.reaction_to);

/** 正式的那句到了，流就换下来：快照可能比 done 先到，所以也按这一轮认。 */
const landed = (stream: Stream | null, messages: readonly ChatMessage[]): Stream | null =>
  stream !== null && (messages.some((m) => m.event_id === stream.landing) || replied(messages, stream.turnId)) ? null : stream;

/** 最近一段读回来之后，和消息排法无关的那几样。 */
function settledBy(state: ChatState, { messages, pending, status, failure_text: text, failure_hint: hint, failure_command: command, failure_action: act }: Snapshot) {
  return {
    pending, status, failureText: text ?? null, failureHint: hint ?? null, failureCommand: command ?? null, failureAction: act ?? null,
    ended: state.ended && { ...state.ended, synced: true },
    stream: landed(state.stream, messages),
    ...landedOut(state, messages),
    unreached: false,
  };
}

/** 一轮收尾后要从哪里读起：上一条回复连它一起（它的渠道标这时才定）之后的全部；点了表情的那句更早就从那句起。
 *  认不出从哪读（眼前还没有回复、那句不在手上）回 null，整段读。 */
export function tailStart(messages: readonly ChatMessage[], reactionTo?: string): number | null {
  const reply = messages.findLast((m) => m.actor !== 'banz' && !m.reaction_to)?.device_seq;
  const target = reactionTo === undefined ? undefined : messages.find((m) => m.event_id === reactionTo)?.device_seq;
  if (reply === undefined || (reactionTo !== undefined && target === undefined)) return null;
  return Math.min(reply, target ?? reply) - 1;
}

/** after 之后的以新读的为准。 */
export function mergeTail<T extends ChatMessage>(held: readonly T[], fresh: readonly T[], after: number): T[] {
  const ids = new Set(fresh.map((m) => m.event_id));
  return arrivalOrder([...held.filter((m) => (m.device_seq ?? 0) <= after && !ids.has(m.event_id)), ...fresh]);
}

/** 派没派以回执为准：回执状态优先用任务条的最新状态，任务不在列表里才用快照里的。 */
export function noteLine(note: ReplyNote, tasks: Pick<TaskView, 'id' | 'title' | 'wording'>[]): { text: string; bad: boolean } {
  if (note.kind === 'unknown_ticket') return { text: note.text, bad: true };
  const task = tasks.find((task) => task.id === note.ticket_id);
  const wording = task?.wording;
  const status = wording === undefined ? note.status_text : wording.confirmed ?? wording.delivered ?? wording.recorded;
  return { text: `${task?.title ?? '任务'} · ${status}`, bad: false };
}

export function chatReducer(state: ChatState, action: Action): ChatState {
  switch (action.type) {
    case 'reset': return { ...initialState, outbox: state.outbox, ...(state.stopping !== undefined && { stopping: state.stopping }) };
    case 'page': {
      const { snapshot } = action;
      // 翻的路上整段换过（跳到了别处、断线重连），这一页就接不上了：拼上去中间缺一段，还看不出来。
      if ((action.dir === 'older' ? state.messages[0] : state.messages.at(-1))?.device_seq !== action.edge) return state;
      const ids = new Set(snapshot.messages.map(m => m.event_id));
      return { ...state, ...landedOut(state, snapshot.messages), stream: landed(state.stream, snapshot.messages), messages: arrivalOrder([...state.messages.filter(m => !ids.has(m.event_id)), ...snapshot.messages]),
        notes: { ...state.notes, ...snapshot.notes }, steps: { ...state.steps, ...snapshot.steps }, files: { ...state.files, ...snapshot.files }, sys: mergeSys(state.sys, snapshot.sys),
        ...(action.dir === 'older' ? { older: snapshot.older === true } : { newer: snapshot.newer === true, live: snapshot.newer !== true }) };
    }
    case 'window':
    case 'latest': {
      const { snapshot } = action;
      const live = action.type === 'latest' || snapshot.newer !== true;
      return { ...state, ...landedOut(state, snapshot.messages), stream: landed(state.stream, snapshot.messages), unreached: false, messages: arrivalOrder(snapshot.messages), notes: snapshot.notes, steps: snapshot.steps ?? {}, files: snapshot.files ?? {}, sys: snapshot.sys ?? [],
        pending: snapshot.pending, status: snapshot.status, failureText: snapshot.failure_text ?? null, failureHint: snapshot.failure_hint ?? null, failureCommand: snapshot.failure_command ?? null, failureAction: snapshot.failure_action ?? null,
        live, older: snapshot.older === true, newer: !live };
    }
    case 'tail': {
      const { snapshot, after } = action;
      const common = settledBy(state, snapshot);
      if (!state.live) return { ...state, ...common };
      const fresh = new Set(snapshot.messages.map((message) => message.event_id));
      return {
        ...state, ...common,
        messages: mergeTail(state.messages, snapshot.messages, after),
        // 标注只有还成立的那几条会给：这一段里的以新的为准。
        notes: { ...Object.fromEntries(Object.entries(state.notes).filter(([id]) => !fresh.has(id))), ...snapshot.notes },
        steps: { ...state.steps, ...snapshot.steps }, files: { ...state.files, ...snapshot.files }, sys: mergeSys(state.sys, snapshot.sys),
      };
    }
    case 'snapshot': {
      const { messages, notes, status } = action.snapshot;
      const known = new Set(messages.map((message) => message.event_id));
      const common = { ...settledBy(state, action.snapshot), ...(action.afterReconnect && status !== 'running' && { stream: null }) };
      if (!state.live) return { ...state, ...common };
      // 快照只有最近一段：已经在眼前的更早的消息留着。断线重连后，或眼前最后一条比这一段还早（中间可能缺着），整段换成新的。
      const first = messages[0]?.device_seq ?? Infinity;
      const apart = messages.length > 0 && (state.messages.at(-1)?.device_seq ?? 0) < first;
      const kept = action.afterReconnect || apart ? [] : state.messages.filter((m) => (m.device_seq ?? 0) < first && !known.has(m.event_id));
      const keep = kept.length > 0;
      return {
        ...state, ...common,
        messages: arrivalOrder([...kept, ...messages]),
        notes: keep ? { ...state.notes, ...notes } : notes,
        steps: keep ? { ...state.steps, ...action.snapshot.steps } : action.snapshot.steps ?? state.steps,
        files: keep ? { ...state.files, ...action.snapshot.files } : action.snapshot.files ?? state.files,
        sys: keep ? mergeSys(state.sys, action.snapshot.sys) : action.snapshot.sys ?? state.sys,
        older: keep ? state.older : action.snapshot.older === true,
      };
    }
    case 'delta': {
      // 重连补发的旧字：那句已经在眼前了。
      if (replied(state.messages, action.delta.turn_id)) return state;
      // 翻在更早的一段时末尾不在眼前：不认新来的，流照旧排在最后。
      const since = { seq: state.live ? state.messages.at(-1)?.device_seq ?? 0 : Infinity, local: state.outbox.map((item) => item.localId) };
      return { ...state, stream: applyDelta(state.stream, action.delta, since), status: 'running', failureText: null, failureHint: null, failureCommand: null, failureAction: null };
    }
    case 'done': {
      const { done } = action;
      const kept = done.ok && done.event_id !== null && !done.reaction_to ? done.event_id : null;
      const stream = state.stream?.turnId !== done.turn_id ? state.stream : kept === null ? null : landed({ ...state.stream, landing: kept }, state.messages);
      // 流过的回复和表情不在快照到之前再占位；没流过的那句跟快照一起换上来。
      const ended = { turnId: done.turn_id, reply: done.ok && done.event_id !== null && !done.reaction_to && state.stream?.turnId !== done.turn_id && !state.messages.some((m) => m.event_id === done.event_id), synced: false };
      const settled = { ...state, stream, ended, ...(state.stopping === (done.conv ?? MAIN_CONV) && { stopping: undefined }) };
      // 主人点停的那一轮没有回复，不是没办成。
      if (!done.ok || (done.event_id === null && !done.stopped)) return { ...settled, status: 'failed', failureText: done.text, failureHint: done.hint ?? null, failureCommand: done.command ?? null, failureAction: done.action ?? null };
      // done 没有 device_seq / inbound_ids；由随后的快照一次带回正确顺序和消费状态。
      return { ...settled, status: 'idle', failureText: null, failureHint: null, failureCommand: null, failureAction: null };
    }
    case 'sendStart': {
      // 发给别的对话的，眼前的末尾不是它的位置。
      const after = action.away ? undefined : state.messages.at(-1)?.device_seq;
      const { localId, text, thread_id: threadId, files, folders, about, conv, replyTo, entities } = action;
      const item: LocalMessage = { localId, text, state: 'sending', ...(conv !== undefined && conv !== MAIN_CONV && { conv }), ...(threadId && { thread_id: threadId }), ...(files?.length && { files }), ...(folders?.length && { folders }),
        ...(about && { about }), ...(replyTo && { replyTo }), ...(entities?.length && { entities }), ...(after !== undefined && { after }) };
      return {
        ...state,
        ...(!action.away && { failureText: null, failureHint: null, failureCommand: null, failureAction: null }),
        outbox: [...state.outbox.filter((other) => other.localId !== localId), item],
      };
    }
    case 'restoreFiles':
      return { ...state, outbox: state.outbox.map((item) => { const files = action.files.get(item.localId); if (!files) return item; return { ...item, files, missing: undefined }; }) };
    case 'stopStart':
      return { ...state, stopping: action.conv };
    case 'stopEnd':
      return state.stopping === action.conv ? { ...state, stopping: undefined } : state;
    case 'unreached':
      return { ...state, unreached: true };
    case 'sendOk': {
      const keyByEvent = { ...state.keyByEvent, [action.eventId]: action.localId };
      if (state.messages.some((message) => message.event_id === action.eventId)) {
        return { ...state, keyByEvent, outbox: state.outbox.filter((item) => item.localId !== action.localId) };
      }
      return {
        ...state,
        keyByEvent,
        outbox: state.outbox.map((item) => item.localId === action.localId
          ? { ...item, state: 'recorded', eventId: action.eventId } : item),
      };
    }
    case 'sendFail':
      return {
        ...state,
        outbox: state.outbox.map((item) => item.localId === action.localId
          ? { ...item, state: action.state, ...(action.reason !== undefined && { reason: action.reason }) } : item),
      };
    case 'discard':
      return { ...state, outbox: state.outbox.filter((item) => item.localId !== action.localId) };
    case 'step': {
      const { step } = action;
      return { ...state, steps: { ...state.steps, [step.turn_id]: upsert(state.steps[step.turn_id] ?? [], step).sort((a, b) => a.seq - b.seq) } };
    }
    case 'file': {
      const key = action.file.turn_id ?? action.file.ticket_id ?? '';
      return { ...state, files: { ...state.files, [key]: upsert(state.files[key] ?? [], action.file) } };
    }
    case 'sys':
      return { ...state, sys: upsert(state.sys, action.line) };
  }
}

/** 本地消息挂在发出时最后那条后面；那条不在眼前（还没有消息、或已翻出这一段）就排在末尾。 */
export function placeOutbox(messages: ChatMessage[], outbox: LocalMessage[]): { at: Map<string, LocalMessage[]>; tail: LocalMessage[] } {
  const at = new Map<string, LocalMessage[]>(); const tail: LocalMessage[] = [];
  for (const item of outbox) {
    const anchor = item.after === undefined ? undefined : messages.findLast((m) => (m.device_seq ?? 0) <= (item.after as number));
    if (anchor) at.set(anchor.event_id, [...(at.get(anchor.event_id) ?? []), item]); else tail.push(item);
  }
  return { at, tail };
}

/**
 * 正在出的回复每段摆在哪一项上面（m:消息号、o:本地号），null 是末尾。
 * 段摆在 core 说的那句上面；core 还没说（或那句还没到眼前）就摆在这段开始出字之后主人新说的第一句上面。
 */
export function placeStream(stream: Stream, messages: ChatMessage[], outbox: LocalMessage[], keyByEvent: Record<string, string>): (string | null)[] {
  const { at, tail } = placeOutbox(messages, outbox);
  const local = (item: LocalMessage) => ({ key: `o:${item.localId}`, eventId: item.eventId, later: (since: Since) => !since.local.includes(item.localId) });
  const slots = [
    ...messages.flatMap((m) => [{ key: `m:${m.event_id}`, eventId: m.event_id as string | undefined,
      later: (since: Since) => m.actor === 'banz' && (m.device_seq ?? 0) > since.seq && !since.local.includes(keyByEvent[m.event_id] ?? '') }, ...(at.get(m.event_id) ?? []).map(local)]),
    ...tail.map(local),
  ];
  // 后一段只往前一段的下面找。
  let from = 0;
  return stream.parts.map((part) => {
    const named = part.before === undefined ? -1 : slots.findIndex((slot, n) => n >= from && slot.eventId === part.before);
    const n = named !== -1 ? named : slots.findIndex((slot, n) => n >= from && slot.later(part.since));
    if (n === -1) { from = slots.length; return null; }
    from = n + 1;
    return (slots[n] as { key: string }).key;
  });
}

export type ReplyPiece = { text: string; before: string | null };
/** 插过话的回复按切点切开；before 那句不在眼前的，这段并进下一段。最后一段 before 为 null，留在回复原位。 */
export function replyPieces(text: string, splits: ReplySplit[], here: (id: string) => boolean): ReplyPiece[] {
  const join = (carry: string, part: string) => [carry, part.trim()].filter((s) => s !== '').join('\n\n');
  const pieces: ReplyPiece[] = [];
  let from = 0; let carry = '';
  for (const { at, before } of splits) {
    const piece = join(carry, text.slice(from, at)); from = at;
    if (here(before)) { pieces.push({ text: piece, before }); carry = ''; } else carry = piece;
  }
  return [...pieces, { text: join(carry, text.slice(from)), before: null }];
}

function arrivalOrder<T extends ChatMessage>(messages: T[]): T[] {
  return [...messages].sort((a, b) => (a.device_seq ?? 0) - (b.device_seq ?? 0));
}

export function mergeSys(old: ChatSysLine[], fresh: ChatSysLine[] | undefined): ChatSysLine[] {
  return (fresh ?? []).reduce(upsert, old);
}
