import { useEffect, useRef } from 'react';
import { MAIN_CONV, aboutPrefix, type ConversationView, type MessageAbout, type NoticeTarget, type SuggestionView, type WaitView } from '@yuan/shared';
import type { Target } from '../bridge-desk.tsx';
import { visibleOrder } from '../conversations.ts';
import { quoteOf } from '../msg-actions.tsx';
import type { Conversation } from '../route.ts';
import type { BoardRead } from '../task-thread.tsx';
import { dropLanding, workspaceNav, type stackTop } from '../workspace.tsx';
import { localKey, type Chat, type ChatLogControls } from './use-chat.ts';
import type { ComposerState } from './use-composer.ts';
import type { CoreData } from './use-core-data.ts';
import { narrowScreen, type Layout } from './use-layout.ts';

/** 空旁聊：没人说过话，也没起名。 */
const isEmptySide = (v: ConversationView | null) => v !== null && v.kind === 'side' && v.last === null && v.title === '';

export type Navigation = ReturnType<typeof useNavigation>;

/** 去哪：换对话、开旁聊、跳到某一句、开右栏某一页、点通知，和要先换过去再发的那几种话。 */
export function useNavigation({ read, chat, log, data, composer, layout, convView, top }: {
  read: BoardRead; chat: Chat; log: ChatLogControls; data: CoreData; composer: ComposerState; layout: Layout;
  /** 眼前这条在左栏的那一项；主线是 null。 */
  convView: ConversationView | null;
  /** 右栏眼下停在哪。 */
  top: ReturnType<typeof stackTop>;
}) {
  const { state, conv, setConv, setError, io, outbox, composerRef } = chat;
  const { convs, bots, tasks, inbox, plans, schedules, pulse, setSuggestions } = data;
  const { workspaceOpen, setWorkspaceOpen, peek, setPeek, bridge, setBridge } = layout;
  const { speech, draft, files, folders, locating, startReply } = composer;
  const onMain = conv === MAIN_CONV;
  // 去回话要回的那句还没读到：读到了再挂上。
  const pendingReply = useRef<string | null>(null);

  /** 眼前这条是开了一句没说、框里也没东西（字、文件、文件夹）的旁聊：走开就收掉。 */
  const blankSide = () => isEmptySide(convs.find(io.convRef.current)) && state.messages.length === 0 && outbox.length === 0
    && draft.trim() === '' && files.length === 0 && folders.length === 0 && !locating;
  const openConv = async (id: Conversation) => {
    setBridge(null);
    setPeek(false);
    const from = io.convRef.current;
    if (id === from) return;
    speech.cancel();
    // 顺手清的，没清掉下次点进去再走开时收；手动归档那条路可能已经归过了。
    if (blankSide()) void convs.archive(from).catch(() => undefined);
    setConv(id);
    composer.switchTo(id);
    log.stick();
    await io.switchTo(id);
  };
  const openBridge = (target: Target) => {
    // 外部 AI 那页盖在对话上面：底下是空旁聊就换回元，关掉那页时落在元上。
    if (blankSide()) void openConv(MAIN_CONV);
    speech.cancel(); layout.peekCancel(); setPeek(false); setBridge(target);
    if (narrowScreen()) setWorkspaceOpen(false);
  };
  /** 跳到某条对话（默认主线）里的某一句：先切过去再找。窄屏上右栏盖着对话，顺手收起。 */
  const jumpTo = async (eventId: string, to: Conversation = MAIN_CONV) => {
    if (narrowScreen()) setWorkspaceOpen(false);
    await openConv(to);
    await log.showMessage(eventId);
  };
  /** 去回话：回到当时问的那句（没记问句就是那件事的来话），框上挂着回它。那句还没读到的，读到再挂。 */
  const answer = async (wait: WaitView) => {
    const ask = wait.ask_event_id;
    pendingReply.current = ask;
    await jumpTo(ask ?? wait.event_id, wait.conv ?? MAIN_CONV);
    const message = ask === null ? undefined : state.messages.find(m => m.event_id === ask);
    if (message && pendingReply.current === ask) { pendingReply.current = null; startReply(message, quoteOf(message)); }
  };
  useEffect(() => {
    const message = pendingReply.current === null ? undefined : state.messages.find(m => m.event_id === pendingReply.current);
    if (message) { pendingReply.current = null; startReply(message, quoteOf(message)); }
  }, [state.messages]);
  /** 任务栏里添加任务：开一条带任务标记的旁聊，这句话当它的第一句发进去；人留在原地。 */
  const addTask = async (text: string) => {
    const view = await convs.create({ kind: 'side', parent: MAIN_CONV, task: text });
    const response = await read('/api/messages', { method: 'POST', body: JSON.stringify({ text, conv: view.id, client_id: localKey() }) });
    if (response.status !== 202) throw new Error((await response.json().catch(() => null) as { error?: string } | null)?.error ?? `发送失败（${response.status}）`);
    void convs.refresh();
  };
  /** 详情页底下那句「跟元说」：发回主对话（bot 的定时发回它那条），带上说的是哪件事，免得元猜；对话里那句上面挂一条回到这件事。 */
  const say = (about: MessageAbout, text: string, to: Conversation = MAIN_CONV, attach: File[] = []) => { void openConv(to).then(() => log.send(`${aboutPrefix(about)}${text}`, undefined, attach, [], undefined, about)); };
  /** 切到那条对话，输入框里替主人起个头。窄屏上右栏盖着对话，顺手收起。 */
  const beginIn = (id: Conversation, head: string) => {
    if (narrowScreen()) setWorkspaceOpen(false);
    void openConv(id);
    composer.begin(head);
  };
  // 推荐：点了先从眼前拿掉；没成不提示，下一次 suggestions.updated 带来的整组会对齐。
  const dropSuggestion = (id: string) => { setSuggestions(list => list.filter(s => s.id !== id)); void read(`/api/suggestions/${id}/drop`, { method: 'POST' }); };
  /** 去做：它那句话原样当主人的话发到元的主线，不管眼前停在哪条对话。 */
  const takeSuggestion = (suggestion: SuggestionView) => {
    setSuggestions(list => list.filter(s => s.id !== suggestion.id));
    void read(`/api/suggestions/${suggestion.id}/take`, { method: 'POST' });
    void openConv(MAIN_CONV).then(() => log.send(suggestion.ask));
  };

  const plainNav = workspaceNav({ route: layout.route, setRoute: layout.setRoute, open: workspaceOpen, setOpen: setWorkspaceOpen, ...top });
  // 交给 bot 的票不开任务页：切到它那条对话、落在「元交来」那张卡上。
  const openTask = (id: string) => {
    const bot = tasks.find(t => t.id === id)?.bot;
    if (bot) void jumpTo(`assign:${id}`, bot.conv); else plainNav.openTask(id);
  };
  const nav = { ...plainNav, openTask };
  const aboutOpener = (a: MessageAbout): (() => void) | null =>
    a.kind === 'task' ? (tasks.some(t => t.id === a.id) ? () => openTask(a.id) : null)
    : a.kind === 'file' ? () => nav.openFile(a.id)
    : a.kind === 'schedule' ? (Array.isArray(schedules) && schedules.some(x => x.id === a.id) ? () => nav.push({ kind: 'schedule', id: a.id }, 'tasks') : null)
    : a.kind === 'plan' ? (plans.some(x => x.id === a.id) ? () => nav.push({ kind: 'plan', id: a.id }, 'tasks') : null)
    // 元的那一拍 id 就叫 pulse，bot 的是它的号。
    : a.id !== 'pulse' ? (bots.find(a.id) ? () => nav.push({ kind: 'bot-pulse', id: a.id }, 'tasks') : null)
    : pulse ? () => nav.push({ kind: 'pulse' }, 'tasks') : null;
  // 窄屏上两边都是盖住整页的抽屉：Esc 退到底就把它收起来。
  layout.backRef.current = peek && narrowScreen() ? () => setPeek(false)
    : bridge && !workspaceOpen ? () => setBridge(null)
    : workspaceOpen && top.detail === null && narrowScreen() ? () => setWorkspaceOpen(false) : nav.back;
  // 点了系统通知：落到那件事；事情已经了结、找不到了，就停在任务页。
  const openNotice = ({ kind, id }: NoticeTarget) => {
    layout.setSheetOpen(false);
    const wait = inbox.find(i => i.wait?.id === id)?.wait;
    if (kind === 'task' && tasks.some(t => t.id === id)) openTask(id);
    else if (kind === 'plan' && plans.some(p => p.id === id)) nav.push({ kind: 'plan', id }, 'tasks');
    else if (kind === 'inbox' && inbox.some(i => i.id === id)) nav.push({ kind: 'inbox', id }, 'tasks');
    else if (kind === 'conv' && convs.find(id)) void openConv(id);
    else if (wait) void answer(wait);
    else nav.showPanel('tasks');
  };

  // 开出来的那条换过去，光标落进输入框（等关卡把焦点还回去之后）。
  // 从大卡里建完落过来时卡还在退场、整页还是 inert，这时 focus 落空，等卡真关（close() 先把焦点还给开卡的钮）之后再放进输入框。
  const landOn = (id: string) => {
    void openConv(id);
    const modal = document.querySelector('dialog:modal');
    if (modal) modal.addEventListener('close', () => composerRef.current?.focus(), { once: true });
    else requestAnimationFrame(() => composerRef.current?.focus());
  };
  // 元刚在眼前这条里开了旁聊：列表读到它再切过去，和主人自己开的一样。
  data.followSide.current = id => void convs.refresh().then(() => landOn(id));
  const warn = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  // 旁聊挂在眼前这条上；眼前就是旁聊的，挂到它的上一级。
  const openSide = () => {
    if (!convs.ready) return;
    const parent = bridge ? MAIN_CONV : convView?.kind === 'side' ? convView.parent ?? MAIN_CONV : conv;
    void convs.create({ kind: 'side', parent }).then(view => landOn(view.id), warn);
  };
  layout.commandRef.current = {
    // 再按一次也落回搜索框，旧查询全选，直接打就换掉。
    search: () => { dropLanding(); if (layout.sideMode !== 'open') layout.expandSide(); layout.askSearch(); },
    side: openSide,
    // 收着就和点顶栏那颗一样展开，露着就和点左栏那颗一样；窄屏滑出来的再按收回。
    sidebar: () => { if (layout.sideMode === 'collapsed') layout.expandSide(); else if (layout.sideToggle) layout.sideToggle(); else setPeek(false); },
    newConversation: () => { if (convs.agents.length > 0) layout.setNewConv(true); },
    settings: () => { if (!layout.sheetOpen) layout.openSettingsAt(); },
    conv: (n: number) => { const id = visibleOrder(convs.list, convs.folded)[n - 1]; if (id !== undefined) void openConv(id); },
  };
  // 停在一条已经归档的（别的窗口归的、上次留下的），或者 core 还不认对话，就回到元。
  const convLost = !onMain && (convs.missing || (convs.ready && convView === null));
  useEffect(() => { if (convLost) void openConv(MAIN_CONV); }, [convLost]);
  // 眼前这条读到哪句就算看到哪句。
  const seenAt = convView?.last?.at ?? null;
  useEffect(() => { if (seenAt !== null) convs.markSeen(conv, seenAt); }, [conv, seenAt]);

  return { openConv, openBridge, landOn, openSide, warn, jumpTo, answer, addTask, say, beginIn, dropSuggestion, takeSuggestion, nav, aboutOpener, openNotice };
}
