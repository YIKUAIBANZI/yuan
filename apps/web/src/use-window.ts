import { useEffect, useRef } from 'react';
import type { Dispatch, RefObject, SetStateAction } from 'react';
import { imeKey } from './ime.ts';
import { covered } from './use-trap.ts';

// 窄到这里左栏只能收着、悬停滑出，和 chat.css、workspace.css 的断点一致。
export const NARROW = '(max-width: 760px)';

export type Commands = { search: () => void; side: () => void; sidebar: () => void; newConversation: () => void; settings: () => void; conv: (n: number) => void };
type Setter<T> = Dispatch<SetStateAction<T>>;

// 大卡（模态 dialog）开着时底下的看板是死的：搜索、旁聊、换对话这些键不该在它背后动。
const modalOpen = () => document.querySelector('dialog:modal') !== null;
// 菜单或大卡开着时，Esc 和打字都先归它们。
const layerOpen = () => document.querySelector(':popover-open, dialog[open]') !== null;

/** 看板挂在 window 上的监听：快捷键和 Mac 菜单、滑出的左栏何时收回。 */
export function useWindowEvents({ setWorkspaceOpen, composerRef, boardRef, peek, setPeek }: {
  setWorkspaceOpen: Setter<boolean>; composerRef: RefObject<HTMLTextAreaElement | null>; boardRef: RefObject<HTMLElement | null>;
  peek: boolean; setPeek: Setter<boolean>;
}) {
  // ⌃⌘S 开合左栏（系统给侧边栏的约定键）；⌘\ 开合右栏；⌘K 搜索、⌘N 旁聊、⇧⌘N 新建对话、⌘, 设置、⌘1…9 换到左栏第几条；Esc 从详情退回；在别处直接打字就落进输入框。
  // Mac 壳的菜单发 yuan:command，和按键走同一个函数。
  const backRef = useRef<() => void>(() => undefined);
  const commandRef = useRef<Commands>({ search: () => undefined, side: () => undefined, sidebar: () => undefined, newConversation: () => undefined, settings: () => undefined, conv: () => undefined });
  useEffect(() => {
    const toggleWorkspace = () => { setWorkspaceOpen(open => !open); };
    const onKey = (event: globalThis.KeyboardEvent) => {
      // ⌃⌘ 一起按的只有这一个；先认掉，别落进下面「⌘ 或 ⌃」的分支。
      if (event.metaKey && event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 's') {
        if (!modalOpen()) { event.preventDefault(); commandRef.current.sidebar(); }
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.shiftKey && event.key.toLowerCase() === 'n') {
        if (!modalOpen()) { event.preventDefault(); commandRef.current.newConversation(); }
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
        const key = event.key.toLowerCase();
        const run = key === ',' ? commandRef.current.settings
          : modalOpen() ? null
          : key === '\\' ? toggleWorkspace
          : key === 'k' ? commandRef.current.search
          : key === 'n' ? commandRef.current.side
          : /^[1-9]$/.test(key) ? () => commandRef.current.conv(Number(key))
          : null;
        if (run) { event.preventDefault(); run(); return; }
      }
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || imeKey(event)) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      const typing = target !== null && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName));
      // 菜单开着时 Esc 先收菜单，大卡开着时先关大卡：那是浏览器和 dialog 自己的事，一下只退一层。
      if (event.key === 'Escape') { if (!target?.closest('[popover], dialog') && !layerOpen()) backRef.current(); return; }
      if (!typing && !layerOpen() && !covered() && (event.key.length === 1 || event.key === 'Process') && event.key !== ' ') composerRef.current?.focus();
    };
    const onCommand = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (detail === 'settings') commandRef.current.settings();
      if (modalOpen()) return;
      if (detail === 'search') commandRef.current.search();
      // 没重新打包的 Mac 壳还发 new-worker：当旁聊。
      if (detail === 'side' || detail === 'new-worker') commandRef.current.side();
      if (detail === 'new-conversation') commandRef.current.newConversation();
      if (detail === 'sidebar') commandRef.current.sidebar();
      if (detail === 'workspace') toggleWorkspace();
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('yuan:command', onCommand);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('yuan:command', onCommand); };
  }, []);
  // 滑出来的左栏：指针走出它、离开窗口、窗口失焦都收回去。不靠左栏自己的 mouseleave：它还没滑到指针底下指针就走了的话，那一下永远等不到。
  useEffect(() => {
    if (!peek) return;
    const close = () => { setPeek(false); };
    const onPointer = (event: PointerEvent) => {
      const side = boardRef.current?.querySelector<HTMLElement>('.side');
      // 设置菜单开在左栏外面，但还算左栏里的东西。
      if (side && event.clientX > side.offsetWidth && !(event.target instanceof Element && event.target.closest('.side'))) close();
    };
    window.addEventListener('pointermove', onPointer); window.addEventListener('pointerdown', onPointer);
    window.addEventListener('blur', close); document.documentElement.addEventListener('mouseleave', close);
    return () => {
      window.removeEventListener('pointermove', onPointer); window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('blur', close); document.documentElement.removeEventListener('mouseleave', close);
    };
  }, [peek]);
  return { backRef, commandRef };
}
