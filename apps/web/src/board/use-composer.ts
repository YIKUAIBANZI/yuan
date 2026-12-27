import { useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import type { FolderRef, TaskView, ThreadView } from '@yuan/shared';
import { MAIN_CONV } from '@yuan/shared';
import { attachLimit, encodeFile, readable, useFileDrop } from '../attach.tsx';
import type { DroppedFolder, HeldFolder } from '../attach.tsx';
import type { ChatMessage } from '../chat-state.ts';
import { applySuggestion, atomicBackspace, composeSubmission, useComposerCommands, type SuggestionItem } from '../composer-commands.ts';
import { keepDraftFiles, readFolders, readReply, useKept, writeFolders, writeReply } from '../kept.ts';
import type { Reply } from '../msg-actions.tsx';
import { quoteBody } from '../quote-body.ts';
import { readConv } from '../route.ts';
import type { Conversation } from '../route.ts';
import { command, type BoardRead } from '../task-thread.tsx';
import { MAIN_THREAD } from '../thread-state.ts';
import { readLocal, removeLocal, writeLocal } from '../ui-state.ts';
import { useSpeech } from '../use-speech.ts';
import { localKey, type Chat, type ChatLogControls } from './use-chat.ts';

// 草稿按对话记（对话 id → 字）；yuan.draft 是以前全局只有一份时的键。
const DRAFTS_KEY = 'yuan.drafts';
const OLD_DRAFT_KEY = 'yuan.draft';
const isText = (v: unknown): v is string => typeof v === 'string';
const isDrafts = (v: unknown): v is Record<string, string> => typeof v === 'object' && v !== null && !Array.isArray(v) && Object.values(v).every(isText);
const readDrafts = () => readLocal(DRAFTS_KEY, {}, isDrafts);
const writeDraft = (id: Conversation, text: string) => {
  writeLocal(DRAFTS_KEY, Object.fromEntries(Object.entries({ ...readDrafts(), [id]: text }).filter(([, t]) => t !== '')));
};
/** 旧键里那份草稿归到启动时停着的那条对话。 */
const startDraft = (id: Conversation) => {
  const old = readLocal(OLD_DRAFT_KEY, '', isText);
  if (old !== '') writeDraft(id, old);
  removeLocal(OLD_DRAFT_KEY);
  return readDrafts()[id] ?? '';
};
// 挂着的文件按对话存一份（眼前这条的也以这里为准，读文件那一下 await 之后拿得到最新的）。
const attached = new Map<Conversation, File[]>();

export type ComposerState = ReturnType<typeof useComposer>;

/** 输入框：草稿、挂着的文件和文件夹、引用、补给哪件任务、命令菜单、听写，和「发出去」。这些按对话各记各的。 */
export function useComposer({ read, chat, send, tasks, threads, stamp, changed }: {
  read: BoardRead; chat: Chat; send: ChatLogControls['send']; tasks: TaskView[]; threads: ThreadView[];
  /** 变了就重读命令菜单的清单。 */
  stamp: string; changed: () => void;
}) {
  const { conv, io, setError, composerRef } = chat;
  const onMain = conv === MAIN_CONV;
  const [draft, setDraft] = useState(() => startDraft(readConv()));
  const [reply, setReply] = useState<Reply | null>(() => readReply(readConv()));
  const [steerTarget, setSteerTarget] = useState<string | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [folders, setFolders] = useState<HeldFolder[]>(() => readFolders(readConv()));
  const [cursor, setCursor] = useState(0);
  const backdropRef = useRef<HTMLDivElement>(null);
  // 补给任务那句在路上：用 ref 不用 state，连点两下时第二下当场就看得见。
  const steerSending = useRef(false);
  // 引用线索、补给任务只在主线上。
  const steering = onMain && steerTarget !== null ? tasks.find(t => t.id === steerTarget && t.ticket_status !== 'ended') ?? null : null;
  const locating = folders.some(f => !f.ref);

  const putFiles = (id: Conversation, list: File[]) => { attached.set(id, list); keepDraftFiles(id, list); if (id === io.convRef.current) setFiles(list); };
  // 选、拖、粘三条路都走这里：空的、读不了的不挂，超了上限整批不挂，都说一句为什么。
  // 读完再接到那条对话眼下的那一份上：连着拖两批不互相盖，读完时已经切走的挂回发起时那条。
  const addFiles = async (added: File[]) => {
    const to = io.convRef.current;
    const { ok, why } = await readable(added);
    const next = [...attached.get(to) ?? [], ...ok];
    const over = attachLimit(next);
    if (to === io.convRef.current) setError(over ?? why ?? '');
    if (over === null && ok.length > 0) putFiles(to, next);
  };
  // 文件夹不上传：先挂一块「在找」，core 认出路径就写上；主人在面板里点了取消就悄悄拿掉，认不出就拿掉并说为什么。
  const addFolders = (found: DroppedFolder[]) => {
    for (const folder of found) {
      const key = localKey();
      const unhold = (why: string | null) => { setFolders(held => held.filter(h => h.key !== key)); if (why !== null) setError(why); };
      setFolders(held => [...held, { key, name: folder.name }]);
      void read('/api/folders/locate', { method: 'POST', body: JSON.stringify(folder) }).then(async response => {
        if (response.status === 204) return unhold(null);
        const body = await response.json() as FolderRef | { error: string };
        if ('error' in body) return unhold(body.error);
        setFolders(held => held.some(h => h.ref?.path === body.path) ? held.filter(h => h.key !== key) : held.map(h => h.key === key ? { ...h, ref: body } : h));
      }, () => unhold(`连接失败，「${folder.name}」未添加`));
    }
  };
  const drop = useFileDrop(added => void addFiles(added), addFolders);

  const commands = useComposerCommands({ read, conv, stamp, draft, cursor, disabled: steering !== null });
  const pickCommand = (item: SuggestionItem) => {
    if (!commands.trigger) return;
    const next = applySuggestion(draft, commands.trigger, item);
    setDraft(next.draft);
    setCursor(next.cursor);
    commands.resetDismiss();
    queueMicrotask(() => {
      const el = composerRef.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(next.cursor, next.cursor);
    });
  };

  const speech = useSpeech(conv, draft, setDraft, composerRef, setError);
  const submit = () => {
    if (speech.state !== 'idle') return;
    const composed = composeSubmission(draft, commands.catalog);
    const text = composed.text;
    if (text === '' && files.length === 0 && folders.length === 0) return;
    if (locating) return;
    // 工人不认主人电脑上的文件夹：拦在这里说清楚，不让文字自己走了、文件夹悄悄丢了。
    if (steering && folders.length > 0) { setError('任务补充说明不支持文件夹'); return; }
    setError('');
    if (steering) {
      // 框上挂了任务：走该任务的补一句接口，不经元猜是哪件事。
      if (steerSending.current) return;
      steerSending.current = true;
      const id = steering.id;
      // 等确认的工夫又打的字不擦：框里还是发出去那一版才清。
      void Promise.all(files.map(encodeFile)).then(encoded => command(read, `/api/tasks/${id}/steer`, { text, files: encoded })).then(
        () => { setDraft(d => d.trim() === text ? '' : d); putFiles(conv, (attached.get(conv) ?? []).filter(f => !files.includes(f))); setSteerTarget(null); changed(); composerRef.current?.focus({ preventScroll: true }); },
        (e: unknown) => { setError(e instanceof Error ? e.message : '没有收到确认，请到任务中查看'); },
      ).finally(() => { steerSending.current = false; });
      return;
    }
    setDraft(''); setCursor(0); putFiles(conv, []); setFolders([]);
    // 回的那句在某条线索上，这句也挂过去；线索只在主线上、还得是看板认得的。
    const thread = onMain && reply?.threadId && threads.some(t => t.id === reply.threadId) ? reply.threadId : undefined;
    const sentText = reply ? quoteBody([{ text: reply.quote, note: '' }], text) : text;
    const entityShift = sentText.length - text.length;
    const entities = composed.entities.map(entity => ({ ...entity, offset: entity.offset + entityShift }));
    send(sentText, thread, files, folders.flatMap(f => f.ref ?? []), reply?.eventId, undefined, entities.length ? entities : undefined);
    setReply(null);
    // 鼠标点的发送：焦点回到框里接着打。
    composerRef.current?.focus({ preventScroll: true });
  };
  /** 回某一句：框上挂着那句（引用里是选中的那段或整句），光标落进框里。 */
  const startReply = (message: ChatMessage, quote: string, threadId = message.thread_id && message.thread_id !== MAIN_THREAD ? message.thread_id : null) => {
    setSteerTarget(null); setError('');
    setReply({ eventId: message.event_id, threadId, mine: message.actor === 'banz', quote });
    composerRef.current?.focus();
  };
  /** 替主人把话起个头，光标落在末尾等着接；框里已经有字就不动它的字。 */
  const begin = (head: string) => {
    setDraft(d => d.trim() === '' ? head : d);
    // 等字画进框里、收起的右栏把焦点还完。
    requestAnimationFrame(() => {
      const el = composerRef.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(el.value.length, el.value.length);
    });
  };
  const steerTo = (id: string) => { setSteerTarget(id); setReply(null); composerRef.current?.focus(); };

  const sendAfterSpeech = useRef(false);
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // 中文输入法选词时的回车、Esc 只管选词。WebKit（Mac 壳）在这一下回车前就报选词结束了，isComposing 是 false，只剩 keyCode 229 认得出。
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    // 听写中：Esc 作废这次，回车先停、等字落进草稿再发。
    if (speech.state !== 'idle' && event.key === 'Escape') { event.preventDefault(); speech.cancel(); return; }
    if (speech.state !== 'idle' && event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (speech.state === 'starting') return;
      sendAfterSpeech.current = true;
      if (speech.state === 'listening') speech.toggle();
      return;
    }
    if (commands.open) {
      if (event.key === 'ArrowDown') { event.preventDefault(); commands.move(1); return; }
      if (event.key === 'ArrowUp') { event.preventDefault(); commands.move(-1); return; }
      if (event.key === 'Escape') { event.preventDefault(); commands.dismiss(); return; }
      if (event.key === 'Tab' && commands.active) { event.preventDefault(); pickCommand(commands.active); return; }
      if (event.key === 'Enter' && !event.shiftKey && commands.active) {
        const exactNoArgAction = commands.trigger?.kind === 'command' && commands.active.kind === 'action' && !commands.active.advance
          && draft.trim().toLowerCase() === `/${commands.active.value.toLowerCase()}`;
        if (!exactNoArgAction) { event.preventDefault(); pickCommand(commands.active); return; }
      }
    }
    if (event.key === 'Backspace' && event.currentTarget.selectionStart === event.currentTarget.selectionEnd) {
      const next = atomicBackspace(draft, event.currentTarget.selectionStart, commands.catalog);
      if (next) { event.preventDefault(); setDraft(next.draft); setCursor(next.cursor); queueMicrotask(() => composerRef.current?.setSelectionRange(next.cursor, next.cursor)); return; }
    }
    // 框上挂着东西时 Esc 先摘掉它；没挂东西的 Esc 留给右栏退一页。
    if (event.key === 'Escape' && (reply !== null || steerTarget !== null)) { event.preventDefault(); setReply(null); setSteerTarget(null); setError(''); return; }
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    submit();
  };
  const onSubmit = (event: FormEvent) => { event.preventDefault(); submit(); };
  useEffect(() => {
    if (speech.state !== 'idle' || !sendAfterSpeech.current) return;
    sendAfterSpeech.current = false;
    // 出错、取消、切走了都没落字，不发。
    if (speech.landed()) submit();
  }, [speech.state]);

  useKept(chat.state.outbox, chat.dispatch, drafts => {
    for (const [id, list] of drafts) if (!attached.has(id)) { attached.set(id, list); if (id === io.convRef.current) setFiles(list); }
  });
  useEffect(() => { writeDraft(conv, draft); }, [conv, draft]);
  useEffect(() => { writeFolders(conv, folders); }, [conv, folders]);
  useEffect(() => { writeReply(conv, reply); }, [conv, reply]);

  /** 换到另一条对话：框上挂的引用、补一句都摘掉；草稿、文件、文件夹各条记各条的，换过去取那条自己的。还在找的文件夹不带走。 */
  const switchTo = (id: Conversation) => {
    setReply(null); setSteerTarget(null); setError('');
    const nextDraft = readDrafts()[id] ?? '';
    setDraft(nextDraft); setCursor(nextDraft.length); setFiles(attached.get(id) ?? []); setFolders(readFolders(id));
  };

  return {
    draft, setDraft, setCursor, reply, setReply, steering, setSteerTarget, files, folders, locating, drop, backdropRef, commands, speech,
    addFiles, pickCommand, onKeyDown, onSubmit, startReply, begin, steerTo, switchTo,
    removeFile: (index: number) => { putFiles(conv, files.filter((_, i) => i !== index)); setError(''); },
    removeFolder: (key: string) => { setFolders(held => held.filter(f => f.key !== key)); setError(''); },
  };
}
