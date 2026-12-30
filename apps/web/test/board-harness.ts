// 整块看板挂起来，按主人看得见的东西查：左栏、对话、输入框、右栏各拿到了什么。用之前要 vi.mock('react') 成 fakeHooks。
import { vi } from 'vitest';
import { Board } from '../src/App.tsx';
import { PermitCards } from '../src/brain.tsx';
import { ChatHead } from '../src/chat-head.tsx';
import { ChatLog } from '../src/chat-log.tsx';
import { Composer } from '../src/composer.tsx';
import { DesktopNotices } from '../src/desktop-notices.tsx';
import { NewBot } from '../src/new-bot.tsx';
import { NewConversation } from '../src/new-conversation.tsx';
import { Sidebar } from '../src/sidebar.tsx';
import { NotebookProvider } from '../src/notebook.tsx';
import { TaskPanelProvider } from '../src/task-panel.tsx';
import { TurnDots } from '../src/turn-dots.tsx';
import { WaitingCard } from '../src/waiting-card.tsx';
import { Workspace } from '../src/workspace.tsx';
import { mount, nodes, type El } from './intro-harness.ts';

export class FakeSource {
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeSource[] = [];
  readyState = FakeSource.OPEN;
  onopen?: () => void;
  onerror?: () => void;
  listeners = new Map<string, (event: MessageEvent<string>) => void>();
  readonly url: string;
  constructor(url: string) { this.url = url; FakeSource.instances.push(this); }
  addEventListener(type: string, handler: (event: MessageEvent<string>) => void) { this.listeners.set(type, handler); }
  close() { this.readyState = FakeSource.CLOSED; }
  send(type: string, data: unknown, lastEventId: string) { this.listeners.get(type)?.({ data: JSON.stringify(data), lastEventId } as MessageEvent<string>); }
}
export const source = () => { const current = FakeSource.instances.at(-1); if (!current) throw new Error('缺少 EventSource'); return current; };

const element = () => ({ addEventListener: () => {}, removeEventListener: () => {}, firstElementChild: null, querySelector: () => null, querySelectorAll: () => [], contains: () => false, focus: () => {}, showModal: () => {}, scrollTo: () => {}, scrollTop: 0, scrollHeight: 0, clientHeight: 0, dataset: {} });

/** 看板自己碰到的那点浏览器对象。extra 并进 window（比如 Mac 壳的 webkit）。 */
export function stubBoard(extra: Record<string, unknown> = {}) {
  const target = new EventTarget();
  FakeSource.instances = [];
  vi.stubGlobal('EventSource', FakeSource);
  vi.stubGlobal('window', { addEventListener: target.addEventListener.bind(target), removeEventListener: target.removeEventListener.bind(target), setInterval: () => 0, clearInterval: () => {}, ...extra });
  vi.stubGlobal('document', { title: '', visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, getElementById: () => null, querySelector: () => null, documentElement: { dataset: {} } });
  vi.stubGlobal('getComputedStyle', () => ({ getPropertyValue: () => '0' }));
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  return { dispatch: (event: Event) => target.dispatchEvent(event) };
}

export function mountBoard({ expand = [], onUnpaired = () => {} }: { expand?: unknown[]; onUnpaired?: () => void } = {}) {
  const opaque = [Sidebar, Workspace, ChatHead, ChatLog, Composer, TurnDots, NewBot, NewConversation, DesktopNotices, PermitCards, WaitingCard, TaskPanelProvider, NotebookProvider].filter(c => !expand.includes(c));
  const board = mount(Board as never, { onUnpaired } as never, { opaque, dom: element });
  const all = () => nodes(board.tree);
  /** 看板递给某一块的东西。 */
  const given = <C extends (props: never) => unknown>(component: C): Parameters<C>[0] => {
    const found = (all().find(e => e.type as unknown === component) as El | undefined)?.props ?? board.expanded(component);
    if (!found) throw new Error(`没渲染 ${component.name}`);
    return found as Parameters<C>[0];
  };
  return { all, given, unmount: board.unmount, draw: () => void board.tree, workspace: () => given(Workspace), sidebar: () => given(Sidebar), composer: () => given(Composer), chatLog: () => given(ChatLog) };
}
