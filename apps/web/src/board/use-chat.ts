import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import type { WheelEvent } from 'react';
import { MAIN_CONV } from '@yuan/shared';
import type { FolderRef, MessageAbout, MessageEntity, ReactionPut, ReactionsResponse, TaskView } from '@yuan/shared';
import { useChatIO } from '../chat-io.ts';
import { reveal } from '../chat-parts.tsx';
import { chatReducer, initialState, type ChatMessage } from '../chat-state.ts';
import { useHoldPlace } from '../hold-place.ts';
import { readOutbox } from '../kept.ts';
import { toggled } from '../msg-actions.tsx';
import { resettle } from '../resettle.ts';
import { CONV_KEY, readConv } from '../route.ts';
import type { Conversation } from '../route.ts';
import { nextPinned } from '../stick.ts';
import type { BoardRead } from '../task-thread.tsx';
import { writeLocal } from '../ui-state.ts';
import { useGutter } from '../use-gutter.ts';
import { useViewReport } from '../view-report.ts';

// 离底部这么近就算贴着底；离顶、离底这么近就去翻下一页。
const PIN_PX = 48;
const PAGE_PX = 320;
/** 一句话在本机的号，也是给 core 的 client_id：随机取，刷新页面后再发也撞不上以前的号。不用 randomUUID：局域网 http 下没有它。 */
export const localKey = () => `local-${[...crypto.getRandomValues(new Uint8Array(12))].map(b => b.toString(16).padStart(2, '0')).join('')}`;

export type Chat = ReturnType<typeof useChat>;

/** 眼前是哪条对话、它的消息和读写。 */
export function useChat(read: BoardRead) {
  const [state, dispatch] = useReducer(chatReducer, initialState, empty => ({ ...empty, outbox: readOutbox() }));
  const [conv, setConv] = useState<Conversation>(() => readConv());
  // 输入框上那行错话：发送、停、挂文件、切对话都往这里说。
  const [error, setError] = useState('');
  const logRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  // 第一屏的消息不做入场动画，之后新到的才做。arrived 里是做过入场的，标记一直留着，中途重画不会把动画掐断。
  const known = useRef<Set<string> | null>(null);
  const arrived = useRef(new Set<string>());
  const io = useChatIO({ read, dispatch, known, arrived, conv, warn: setError });
  useEffect(() => { writeLocal(CONV_KEY, conv); }, [conv]);
  // 别的对话没发成的话也记着，眼前只画、只算这一条的。
  const outbox = state.outbox.filter(item => (item.conv ?? MAIN_CONV) === conv);
  return { state, dispatch, conv, setConv, error, setError, logRef, pinnedRef, composerRef, known, arrived, io, outbox };
}

export type ChatLogControls = ReturnType<typeof useChatLog>;

/** 中间那一栏的滚动、翻页和发送：新到的要不要跟着走、离开了底部没有、跳到某一句。tasks 变了卡会长高，也要重摆。 */
export function useChatLog(read: BoardRead, chat: Chat, tasks: TaskView[]) {
  const { state, dispatch, io, logRef, pinnedRef, known } = chat;
  // 对话没贴着底；这期间下面有没有新到的。
  const [away, setAway] = useState(false);
  const [below, setBelow] = useState(false);
  const pendingJump = useRef<string | null>(null);
  const lastTop = useRef(0);
  // 往上翻页前记下高度，翻完把眼前这句留在原地。
  const anchor = useRef<{ height: number; top: number; edge: string } | null>(null);
  const tailRef = useRef('');
  const shown = useRef<{ first: string | undefined; height: number }>({ first: undefined, height: 0 });
  // 点了「回到最新」正在往下滚：滚到底之前不算离开底部，免得那个钮闪一下。
  const landing = useRef(false);

  // 翻页、跳转、新消息之后把滚动位置摆对。
  useLayoutEffect(() => {
    const log = logRef.current;
    if (log === null) return;
    // 翻的路上整段换过，那一页没接上，记的高度也作废。
    const from = state.messages.some(m => m.event_id === anchor.current?.edge) ? anchor.current : null;
    anchor.current = null;
    if (from) log.scrollTop = from.top + log.scrollHeight - from.height;
    if (pendingJump.current) {
      const node = document.getElementById(`message-${pendingJump.current}`);
      if (node) { pendingJump.current = null; pinnedRef.current = false; reveal(node); }
    } else if (pinnedRef.current && state.live) log.scrollTop = log.scrollHeight;
    // 换对话、忘掉、跳到远处的一句：整段换了或变矮了。往上翻页也会换掉第一条，那是接着滚，不碰。
    const was = shown.current;
    shown.current = { first: state.messages[0]?.event_id, height: log.scrollHeight };
    if (!from && (was.first !== shown.current.first || shown.current.height < was.height)) resettle(log);
    // 没贴着底时，末尾多了东西才算「下面有新的」；往上翻出来的旧消息不算。
    const tail = `${state.messages.at(-1)?.event_id ?? ''}:${state.stream?.length ?? 0}`;
    if (!pinnedRef.current && state.live && tailRef.current !== '' && tail !== tailRef.current) setBelow(true);
    tailRef.current = tail;
    // 一屏装不满、滚不动，就没有滚动事件来触发翻页：这里自己接着翻。
    if (state.older && log.scrollHeight - log.clientHeight < PAGE_PX) void loadPage('older');
  }, [state.messages, state.outbox, state.stream, state.failureText, state.notes, state.live, tasks]);
  useGutter(logRef);

  // 贴着底时，版面变了（右栏开合、输入框变高）或内容自己长高了（图片加载出来）也跟着贴住；没贴底时眼前那行不动。
  const hold = useHoldPlace(logRef, () => pinnedRef.current, lastTop);
  useViewReport(logRef, read, state.messages);
  useEffect(() => { known.current ??= state.messages.length > 0 ? new Set() : null; for (const m of state.messages) known.current?.add(m.event_id); }, [state.messages]);
  // 刚点的表情先照点的画；core 收下就换成它给的那一排，没收下退回点之前。
  const [reacted, setReacted] = useState<Record<string, string[]>>({});
  const react = async (message: ChatMessage, emoji: string, on: boolean) => {
    const id = message.event_id;
    const before = reacted[id] ?? message.reactions ?? [];
    setReacted(r => ({ ...r, [id]: toggled(before, emoji, on) }));
    const body: ReactionPut = { emoji, on };
    const response = await read(`/api/messages/${encodeURIComponent(id)}/reactions`, { method: 'PUT', body: JSON.stringify(body) }).catch(() => null);
    const after = response?.ok ? (await response.json() as ReactionsResponse).reactions : before;
    setReacted(r => ({ ...r, [id]: after }));
  };

  /** 贴回底部，「回到最新」收掉。 */
  const stick = () => { pinnedRef.current = true; setAway(false); setBelow(false); };
  /** 整段换成最新的一页，眼前留着的旧消息一条不留（忘掉之后必须这样，不然忘了的话还挂在屏上）。 */
  const reloadChat = async () => {
    stick();
    const snapshot = await io.fetchPage();
    if (snapshot) dispatch({ type: 'latest', snapshot });
  };
  /** 回到最新：在看更早的一段就先把最新一段换回来，再滚到底。 */
  const toLatest = async () => {
    if (!state.live) { await reloadChat(); return; }
    stick();
    landing.current = true;
    const still = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight, behavior: still ? 'auto' : 'smooth' });
  };
  const send = (text: string, threadId?: string, sent: File[] = [], pointed: FolderRef[] = [], replyTo?: string, about?: MessageAbout, entities?: MessageEntity[]) => {
    const to = io.convRef.current;
    void (async () => {
      if (!state.live) await toLatest();
      stick();
      await io.post(to, localKey(), text, threadId, sent, pointed, replyTo, about, entities);
    })();
  };
  /** 眼前这条里的某一句：在眼前就滚过去，不在就把它周围那一段换上来。 */
  const showMessage = async (eventId: string) => {
    const node = document.getElementById(`message-${eventId}`);
    if (node) { pinnedRef.current = false; setAway(true); reveal(node); return; }
    const snapshot = await io.fetchPage({ around: eventId });
    if (!snapshot) return;
    pendingJump.current = eventId;
    dispatch({ type: 'window', snapshot });
    setAway(true);
  };
  const loadPage = async (dir: 'older' | 'newer') => {
    const edge = dir === 'older' ? state.messages[0] : state.messages.at(-1);
    if (io.paging.current || edge?.device_seq === undefined) return;
    io.paging.current = true;
    try {
      const snapshot = await io.fetchPage({ [dir === 'older' ? 'before' : 'after']: String(edge.device_seq) });
      if (!snapshot) return;
      const log = logRef.current;
      if (dir === 'older' && log) anchor.current = { height: log.scrollHeight, top: log.scrollTop, edge: edge.event_id };
      dispatch({ type: 'page', dir, edge: edge.device_seq, snapshot });
    } finally { io.paging.current = false; }
  };
  const onScroll = () => {
    const log = logRef.current;
    if (log === null || log.clientHeight === 0) return;
    const fromBottom = log.scrollHeight - log.scrollTop - log.clientHeight;
    const up = log.scrollTop < lastTop.current; const still = log.scrollTop === lastTop.current; lastTop.current = log.scrollTop;
    if (landing.current) { if (fromBottom >= PIN_PX) return; landing.current = false; }
    // 贴着底、没往上翻，却离底远了：是内容自己长高了（图片加载出来），不是主人翻走的，接着贴住。
    if (pinnedRef.current && !up && fromBottom >= PIN_PX) { log.scrollTop = log.scrollHeight; return; }
    // 位置没变的滚动事件（resettle 挪 1px 再挪回来）不是主人滚的：内容变矮时人正好被夹在底上，不能当成他自己滚回了底。
    if (!still) {
      pinnedRef.current = nextPinned(pinnedRef.current, up, fromBottom, PIN_PX);
      setAway(!pinnedRef.current);
      if (pinnedRef.current) setBelow(false);
    }
    if (state.older && log.scrollTop < PAGE_PX) void loadPage('older');
    if (state.newer && fromBottom < PAGE_PX) void loadPage('newer');
  };
  const onWheel = (event: WheelEvent<HTMLElement>) => {
    const log = logRef.current;
    if (log === null) return;
    // 顶栏浮在对话上面却不是它的祖先：停在顶栏上的滚轮自己转给对话。
    if (!log.contains(event.target as Node)) log.scrollTop += event.deltaY;
    // 滚动事件下一帧才到，中间来一段输出就先被拉回底了：滚轮往上当场松开。
    if (event.deltaY < 0 && log.scrollTop > 0) { pinnedRef.current = false; setAway(true); }
  };

  return { away, below, reacted, react, stick, reloadChat, toLatest, send, showMessage, loadPage, hold, onScroll, onWheel };
}
