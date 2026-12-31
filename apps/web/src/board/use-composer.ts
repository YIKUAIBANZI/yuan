import { useEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import type { FolderRef, TaskView, ThreadView } from '@yuan/shared';
import { MAIN_CONV } from '@yuan/shared';
import { imeKey } from '../ime.ts';
import { attachLimit, encodeFile, readable, useFileDrop } from '../attach.tsx';
import type { DroppedFolder, HeldFolder } from '../attach.tsx';
import type { ChatMessage } from '../chat-state.ts';
import { applySuggestion, atomicBackspace, composeSubmission, useComposerCommands, type SuggestionItem } from '../composer-commands.ts';
import { openDrafts } from '../drafts.ts';
import { useKept } from '../kept.ts';
import { wholeOf, type Reply } from '../msg-actions.tsx';
import { quoteBody } from '../quote-body.ts';
import { readConv } from '../route.ts';
import type { Conversation } from '../route.ts';
import { command, type BoardRead } from '../task-thread.tsx';
import { MAIN_THREAD } from '../thread-state.ts';
import { overText } from '../too-long.tsx';
import { useSpeech } from '../use-speech.ts';
import { localKey, type Chat, type ChatLogControls } from './use-chat.ts';

export type ComposerState = ReturnType<typeof useComposer>;

/** 输入框：草稿、挂着的文件和文件夹、引用、补给哪件任务、命令菜单、听写，和「发出去」。这些按对话各记各的。 */
export function useComposer({ read, chat, send, tasks, threads, stamp, changed }: {
  read: BoardRead; chat: Chat; send: ChatLogControls['send']; tasks: TaskView[]; threads: ThreadView[];
  /** 变了就重读命令菜单的清单。 */
  stamp: string; changed: () => void;
}) {
  const { conv, io, setError, composerRef } = chat;
  const onMain = conv === MAIN_CONV;
  const [drafts] = useState(() => openDrafts(readConv()));
  const [first] = useState(() => drafts.enter(readConv()));
  const [draft, setDraft] = useState(first.text);
  const [reply, setReply] = useState<Reply | null>(first.reply);
  const [steerTarget, setSteerTarget] = useState<string | null>(null);
  const [files, setFiles] = useState<File[]>(first.files);
  const [folders, setFolders] = useState<HeldFolder[]>(first.folders);
  const [cursor, setCursor] = useState(0);
  const backdropRef = useRef<HTMLDivElement>(null);
  // 补给任务那句在路上：用 ref 不用 state，连点两下时第二下当场就看得见。
  const steerSending = useRef(false);
  // 引用线索、补给任务只在主线上。
  const steering = onMain && steerTarget !== null ? tasks.find(t => t.id === steerTarget && t.ticket_status !== 'ended') ?? null : null;
  // 刷新后附件还在读回来的那一下也算：这时发出去会漏掉它们。
  const locating = folders.some(f => !f.ref) || drafts.reading(conv);

  // 挂着的文件以 drafts 里那份为准：读文件那一下 await 之后拿得到最新的，切走了的对话也接得上。
  const putFiles = (id: Conversation, list: File[]) => { drafts.put(id, { files: list }); if (id === io.convRef.current) setFiles(list); };
  // 选、拖、粘三条路都走这里：空的、读不了的不挂，超了上限整批不挂，都说一句为什么。
  // 读完再接到那条对话眼下的那一份上：连着拖两批不互相盖，读完时已经切走的挂回发起时那条。
  const addFiles = async (added: File[]) => {
    const to = io.convRef.current;
    const { ok, why } = await readable(added);
    await drafts.ready(to);
    const next = [...drafts.files(to), ...ok];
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
  const composed = composeSubmission(draft, commands.catalog);
  const { text } = composed;
  // 真正发出去的那段：回某一句时引用拼在前面，字数也按这段算。
  const sentText = reply && !steering ? quoteBody([{ text: reply.quote, note: '' }], text) : text;
  const over = overText(sentText);
  // 回的那句在某条线索上，这句也挂过去；线索只在主线上、还得是看板认得的。
  const known = (threadId: string | null | undefined) => onMain && threadId && threads.some(t => t.id === threadId) ? threadId : undefined;
  const submit = () => {
    if (speech.state !== 'idle') return;
    if (text === '' && files.length === 0 && folders.length === 0) return;
    if (locating || over > 0) return;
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
        () => {
          // 等确认时可能已经切走了：发走的是 conv 这条的，清也只清它的。
          const rest = drafts.text(conv).trim() === text ? '' : drafts.text(conv);
          const left = drafts.files(conv).filter(f => !files.includes(f));
          if (rest === '' && left.length === 0) drafts.sent(conv); else drafts.put(conv, { text: rest, files: left });
          if (conv === io.convRef.current) { setDraft(d => d.trim() === text ? '' : d); setFiles(left); }
          setSteerTarget(null); changed(); composerRef.current?.focus({ preventScroll: true });
        },
        (e: unknown) => { setError(e instanceof Error ? e.message : '没有收到确认，请到任务中查看'); },
      ).finally(() => { steerSending.current = false; });
      return;
    }
    drafts.sent(conv);
    setDraft(''); setCursor(0); setFiles([]); setFolders([]);
    const entityShift = sentText.length - text.length;
    const entities = composed.entities.map(entity => ({ ...entity, offset: entity.offset + entityShift }));
    send(sentText, known(reply?.threadId), files, folders.flatMap(f => f.ref ?? []), reply?.eventId, undefined, entities.length ? entities : undefined);
    setReply(null);
    // 鼠标点的发送：焦点回到框里接着打。
    composerRef.current?.focus({ preventScroll: true });
  };
  /** 回某一句，话是现成的（点了那句下面的选项）：发出去和手动回复一样；框里打着的字不动。 */
  const answer = (message: ChatMessage, say: string) => send(quoteBody([{ text: wholeOf(message), note: '' }], say), known(message.thread_id), [], [], message.event_id);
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
    if (imeKey(event)) return;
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

  useKept(chat.state.outbox, chat.dispatch);
  useEffect(() => drafts.listen({
    onFiles: (id, list, lost) => {
      if (id !== io.convRef.current) return;
      setFiles(list);
      if (lost.length > 0) setError(`${lost.map(name => `「${name}」`).join('')}未能恢复，请重新添加`);
    },
    onSent: id => { if (id === io.convRef.current) { setDraft(''); setCursor(0); setFiles([]); setFolders([]); setReply(null); } },
  }), [drafts]);
  // 附件不从这里记：putFiles 当场就记了，这里拿到的可能还是上一次画的。
  useEffect(() => { drafts.put(conv, { text: draft, folders, reply }); }, [conv, draft, folders, reply]);

  /** 换到另一条对话：框上挂的引用、补一句都摘掉；草稿、文件、文件夹各条记各条的，换过去取那条自己的。还在找的文件夹不带走。 */
  const switchTo = (id: Conversation) => {
    setSteerTarget(null); setError('');
    drafts.put(io.convRef.current, { reply: null });
    const next = drafts.enter(id);
    setDraft(next.text); setCursor(next.text.length); setReply(next.reply); setFiles(next.files); setFolders(next.folders);
  };

  return {
    draft, setDraft, setCursor, reply, setReply, steering, setSteerTarget, files, folders, locating, over, drop, backdropRef, commands, speech,
    addFiles, pickCommand, onKeyDown, onSubmit, startReply, answer, begin, steerTo, switchTo,
    removeFile: (index: number) => { putFiles(conv, files.filter((_, i) => i !== index)); setError(''); },
    removeFolder: (key: string) => { setFolders(held => held.filter(f => f.key !== key)); setError(''); },
  };
}
