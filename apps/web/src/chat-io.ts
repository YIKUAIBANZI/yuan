import { useCallback, useRef } from 'react';
import type { Dispatch, RefObject } from 'react';
import { MAIN_CONV, MAX_TEXT_LENGTH, RECENT_MESSAGES } from '@yuan/shared';
import type { FolderRef, MessageAbout, MessageEntity, MessagesResponse, RecordedResponse } from '@yuan/shared';
import { encodeFile } from './attach.tsx';
import { mergeSys, mergeTail, tailStart, type Action } from './chat-state.ts';
import type { BoardRead } from './task-thread.tsx';

/** 中间那一栏的读写：眼前是哪条对话（convRef），消息的快照、翻页、发送、停都带上它。主线不带 conv，跟旧 core 说的话一模一样。 */
export function useChatIO({ read, dispatch, known, arrived, conv, warn }: {
  read: BoardRead; dispatch: Dispatch<Action>;
  known: RefObject<Set<string> | null>; arrived: RefObject<Set<string>>;
  conv: string; warn: (text: string) => void;
}) {
  const convRef = useRef(conv);
  const snapshotSeq = useRef({ issued: 0, applied: 0 });
  const paging = useRef(false);
  // 各条对话上次读到的最新一段：切回去先照它画，新的到了换掉。
  const last = useRef(new Map<string, MessagesResponse>());
  // 上一次停没送到，那句话还挂着。
  const unsent = useRef(false);
  const path = (query: Record<string, string> = {}) => {
    const q = new URLSearchParams(query);
    if (convRef.current !== MAIN_CONV) q.set('conv', convRef.current);
    const s = q.toString();
    return s === '' ? '/api/messages' : `/api/messages?${s}`;
  };

  /** 读到的快照也交回去（读完已经换了对话就是 null）：流里刚收尾的那一轮要从里面找那句话。 */
  const refresh = useCallback(async (afterReconnect = false): Promise<MessagesResponse | null> => {
    const seq = ++snapshotSeq.current.issued;
    const asked = convRef.current;
    try {
      const response = await read(path());
      if (!response.ok) return null;
      const snapshot = await response.json() as MessagesResponse;
      // 中途换了对话的不要；晚到的旧响应不能盖掉新的快照。
      if (asked !== convRef.current) return null;
      if (seq >= snapshotSeq.current.applied) {
        snapshotSeq.current.applied = seq;
        last.current.set(asked, snapshot);
        dispatch({ type: 'snapshot', snapshot, afterReconnect });
      }
      return snapshot;
    } catch {
      // 连接状态由 SSE 负责显示，连上后会重拉；眼前什么都没有时另说一句。
      if (asked === convRef.current && seq >= snapshotSeq.current.applied) dispatch({ type: 'unreached' });
      return null;
    }
  }, [read]);

  /** 一轮收尾、发出一句之后：只读缺的那一段接上。手上没有可接的、缺的比一页还多，就整段读。 */
  const catchUp = useCallback(async (reactionTo?: string): Promise<MessagesResponse | null> => {
    const asked = convRef.current;
    const held = last.current.get(asked);
    const after = held ? tailStart(held.messages, reactionTo) : null;
    if (after === null) return refresh();
    const seq = ++snapshotSeq.current.issued;
    try {
      const response = await read(path({ after: String(after), limit: '200' }));
      if (!response.ok) return null;
      const snapshot = await response.json() as MessagesResponse;
      if (asked !== convRef.current) return null;
      if (snapshot.newer) return refresh();
      if (seq >= snapshotSeq.current.applied) {
        snapshotSeq.current.applied = seq;
        const newest = last.current.get(asked) ?? snapshot;
        // 和单读最新一段一样长：切回来先照着画的这一份里多出更早的话，跳过去时会以为它已经在眼前。
        const messages = mergeTail(newest.messages, snapshot.messages, after);
        last.current.set(asked, { ...newest, ...snapshot, messages: messages.slice(-RECENT_MESSAGES), older: newest.older || messages.length > RECENT_MESSAGES,
          notes: { ...newest.notes, ...snapshot.notes }, steps: { ...newest.steps, ...snapshot.steps }, files: { ...newest.files, ...snapshot.files }, sys: mergeSys(newest.sys ?? [], snapshot.sys) });
        dispatch({ type: 'tail', snapshot, after });
      }
      return snapshot;
    } catch {
      if (asked === convRef.current && seq >= snapshotSeq.current.applied) dispatch({ type: 'unreached' });
      return null;
    }
  }, [read, refresh]);

  /** 整段换上来的消息（翻页、跳转、换对话）不做入场动画。 */
  const settle = (snapshot: MessagesResponse) => { for (const m of snapshot.messages) { known.current?.add(m.event_id); arrived.current.delete(m.event_id); } return snapshot; };
  /** 读一段；读完已经换了对话、没连上，都当没读到。读最新一段的路上已经读到了更新的，就给那一份：眼前在看旧话时，那次读没把它换上来。 */
  const fetchPage = async (query: Record<string, string> = {}) => {
    const asked = convRef.current;
    const newest = Object.keys(query).length === 0;
    const seq = newest ? ++snapshotSeq.current.issued : 0;
    try {
      const response = await read(path(query));
      if (!response.ok || asked !== convRef.current) return null;
      const snapshot = await response.json() as MessagesResponse;
      if (asked !== convRef.current) return null;
      if (newest) {
        if (seq < snapshotSeq.current.applied) return settle(last.current.get(asked) ?? snapshot);
        snapshotSeq.current.applied = seq;
        last.current.set(asked, snapshot);
      }
      return settle(snapshot);
    } catch {
      if (newest && asked === convRef.current && seq >= snapshotSeq.current.applied) dispatch({ type: 'unreached' });
      return null;
    }
  };

  // localId 也是给 core 的 client_id：重发同一句号不变，core 认出已经落过盘就不记第二遍。
  // asked 是按下发送那一刻眼前的对话：调用方先等别的（回到最新）再发，中途换了对话也还发给原来那条。
  const post = useCallback(async (asked: string, localId: string, text: string, threadId?: string, sent: File[] = [], pointed: FolderRef[] = [], replyTo?: string, about?: MessageAbout, entities?: MessageEntity[]) => {
    const here = () => asked === convRef.current;
    const start = (files: File[]) => dispatch({ type: 'sendStart', conv: asked, away: !here(), localId, text, thread_id: threadId, files, folders: pointed, about, replyTo, entities });
    start(sent);
    // 挂上之后才读不了的文件（被挪走、被改了权限）不带，话照发。
    const encoded = await Promise.allSettled(sent.map(encodeFile));
    const kept = sent.filter((_, i) => encoded[i]?.status === 'fulfilled');
    const lost = sent.filter((_, i) => encoded[i]?.status === 'rejected').map(f => `「${f.name}」`).join('');
    if (lost !== '') {
      if (text.trim() === '' && kept.length === 0 && pointed.length === 0) { dispatch({ type: 'sendFail', localId, state: 'rejected', reason: `${lost}无法读取，未发送。` }); return; }
      start(kept);
      if (here()) warn(`${lost}无法读取，未添加`);
    }
    const body = JSON.stringify({ text, client_id: localId, ...(asked !== MAIN_CONV && { conv: asked }), ...(threadId && { thread_id: threadId }), ...(replyTo && { reply_to: replyTo }), ...(about && { about }),
      ...(entities?.length ? { entities } : {}),
      ...(kept.length > 0 && { files: encoded.flatMap(r => r.status === 'fulfilled' ? [r.value] : []) }),
      ...(pointed.length > 0 && { folders: pointed.map(f => f.path) }) });
    let response: Response;
    try {
      response = await read('/api/messages', { method: 'POST', body });
    } catch {
      // 响应丢了不代表没落盘，所以不说"发送失败"。
      dispatch({ type: 'sendFail', localId, state: 'unconfirmed' });
      return;
    }
    if (response.status === 202) {
      const { event_id: eventId } = await response.json() as RecordedResponse;
      // 人已经在别处：core 收下了就不用记，回那条对话时从快照里读。
      if (!here()) { dispatch({ type: 'discard', localId }); return; }
      known.current?.add(eventId);
      dispatch({ type: 'sendOk', localId, eventId });
      void catchUp();
      return;
    }
    const said = (await response.json().catch(() => null) as { error?: string } | null)?.error;
    const fallback = response.status === 413 ? (kept.length > 0 ? '文件太大' : `太长了，上限 ${MAX_TEXT_LENGTH} 字`) : `服务拒收了这条消息（${response.status}）`;
    dispatch({ type: 'sendFail', localId, state: 'rejected', reason: `${said ?? fallback}，未发送。` });
  }, [read, catchUp]);

  return {
    convRef, paging, refresh, catchUp, post, fetchPage,
    /** 忘掉了东西：存着的各段里可能还有，全不要了。 */
    forget: () => last.current.clear(),
    /** 换到另一条：眼前的全丢掉，第一屏不做入场；有上次读到的先画上，再读它最新的一段。 */
    switchTo: async (id: string) => {
      convRef.current = id;
      known.current = null;
      dispatch({ type: 'reset' });
      // 上次在不在跑、失没失败是旧事，不照着画。
      const cached = last.current.get(id);
      if (cached) dispatch({ type: 'latest', snapshot: settle({ ...cached, status: 'idle', pending: [], failure_text: undefined, failure_hint: undefined, failure_command: undefined, failure_action: undefined }) });
      const snapshot = await fetchPage();
      if (snapshot) dispatch({ type: 'latest', snapshot });
    },
    stop: () => {
      const asked = convRef.current;
      dispatch({ type: 'stopStart', conv: asked });
      void read('/api/agent/stop', { method: 'POST', ...(asked !== MAIN_CONV && { body: JSON.stringify({ conv: asked }) }) })
        .then(async r => {
          if (unsent.current) { unsent.current = false; warn(''); }
          // 停被拒（比如这条对话没了）要说出来，不然看着像停了。状态照样重读。
          if (!r.ok) warn((await r.json() as { error: string }).error);
          refresh();
        }, () => { if (asked === convRef.current) { unsent.current = true; warn('停止请求未送达，请重试'); } })
        .finally(() => dispatch({ type: 'stopEnd', conv: asked }));
    },
  };
}
