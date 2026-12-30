import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { Target } from '../bridge-desk.tsx';
import { ROUTE_KEY, isRoute } from '../route.ts';
import type { Route } from '../route.ts';
import type { SettingsAt } from '../settings/sheet.tsx';
import { isSideWidth, type SideMode } from '../sidebar.tsx';
import { applyColor, applyTheme, readColor, readLocal, readShown, readTheme, writeColor, writeLocal, writeShown, writeTheme } from '../ui-state.ts';
import type { ColorChoice, ThemeChoice } from '../ui-state.ts';
import { NARROW, useWindowEvents } from '../use-window.ts';
import { useMoving } from '../use-moving.ts';
import { CHAT_MIN, WS_MIN, isWidth } from '../workspace.tsx';

// 浏览器本地记的界面偏好：读不到当默认。
const WORKSPACE_KEY = 'yuan.workspace';
const WIDTH_KEY = 'yuan.ws-width';
const SIDE_KEY = 'yuan.side';
const SIDE_WIDTH_KEY = 'yuan.side-width';
// 指针在侧栏钮上停够这么久才滑出左栏：路过不算。
const PEEK_DWELL = 120;
export const HOME: Route = { panel: 'tasks', tab: 'today', stack: [] };
const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
export const narrowScreen = () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(NARROW).matches;
const wideScreen = () => typeof window === 'undefined' || typeof window.matchMedia !== 'function' || window.matchMedia('(min-width: 900px)').matches;
/** 左栏只能滑出：窄屏，或者并排着会把对话挤到 CHAT_MIN 以下（右栏开着时按压到最窄算）。按窗口宽度算、不按对话栏实测宽度，免得来回抖；宽度和右栏外边距（--s2）从 CSS 变量读。 */
const cramped = (board: HTMLElement | null, wsOpen: boolean) => {
  if (narrowScreen()) return true;
  if (board === null) return false;
  const css = getComputedStyle(board);
  const px = (name: string) => parseFloat(css.getPropertyValue(name));
  return window.innerWidth < px('--side-width') + CHAT_MIN + (wsOpen ? WS_MIN + 2 * px('--s2') : 0);
};
/** 左栏最宽能到多少：对话留够 CHAT_MIN；右栏开着时再给它留出最窄那一截和两边外边距。 */
export const sideRoom = (board: HTMLElement | null, wsOpen: boolean) => {
  if (board === null) return Infinity;
  const s2 = parseFloat(getComputedStyle(board).getPropertyValue('--s2'));
  return board.clientWidth - CHAT_MIN - (wsOpen ? WS_MIN + 2 * s2 : 0);
};

export type Layout = ReturnType<typeof useLayout>;

/** 看板怎么摆：左右栏开合和宽度、右栏停在哪页、开着哪张卡、快捷键，还有日夜、颜色、对话里显示什么。 */
export function useLayout({ boardRef, logRef, pinnedRef, composerRef }: {
  boardRef: RefObject<HTMLElement | null>; logRef: RefObject<HTMLDivElement | null>; pinnedRef: RefObject<boolean>; composerRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const [workspaceOpen, setWorkspaceOpen] = useState<boolean>(() => readLocal(WORKSPACE_KEY, wideScreen(), isBool));
  const [route, setRoute] = useState<Route>(() => readLocal(ROUTE_KEY, HOME, isRoute));
  const [theme, setTheme] = useState<ThemeChoice>(() => readTheme());
  const [color, setColor] = useState<ColorChoice>(() => readColor());
  const [showBrain, setShowBrain] = useState<boolean>(() => readShown('brain'));
  const [showSteps, setShowSteps] = useState<boolean>(() => readShown('steps'));
  const [sheetOpen, setSheetOpen] = useState(false);
  // 从别处（资料页的一行、输入框的胶囊）点进设置时直接落在哪个分区；null 是回到上次停的那个。
  const [settingsAt, setSettingsAt] = useState<SettingsAt>(null);
  const openSettingsAt = (at: SettingsAt = null) => { setSettingsAt(at); setSheetOpen(true); };
  const openSettings = (section?: string, page?: string) => openSettingsAt(section ? { section, page } : null);
  const [newConv, setNewConv] = useState(false);
  const [newBot, setNewBot] = useState(false);
  const [bridge, setBridge] = useState<Target | null>(null);
  useEffect(() => {
    if (!bridge) return;
    const media = window.matchMedia(NARROW);
    const onNarrow = () => { if (media.matches) setWorkspaceOpen(false); };
    media.addEventListener('change', onNarrow);
    return () => media.removeEventListener('change', onNarrow);
  }, [bridge]);
  const [wsWidth, setWsWidth] = useState<number | null>(() => readLocal(WIDTH_KEY, null, isWidth));
  const [sideOpen, setSideOpen] = useState<boolean>(() => readLocal(SIDE_KEY, true, isBool));
  const [sideWidth, setSideWidth] = useState<number | null>(() => readLocal(SIDE_WIDTH_KEY, null, isSideWidth));
  // 左栏只能滑出（窄屏或三栏挤不下，见 cramped）。
  const [narrow, setNarrow] = useState(narrowScreen);
  const [peek, setPeek] = useState(false);
  const peekTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const peekSoon = () => { peekTimer.current = setTimeout(() => setPeek(true), PEEK_DWELL); };
  const peekCancel = () => { clearTimeout(peekTimer.current); };
  const sideMode: SideMode = sideOpen && !narrow ? 'open' : peek ? 'peek' : 'collapsed';
  useMoving(boardRef, logRef, pinnedRef, sideMode === 'open', workspaceOpen);

  const { backRef, commandRef } = useWindowEvents({ setWorkspaceOpen, composerRef, boardRef, peek, setPeek });
  useEffect(() => { writeLocal(WORKSPACE_KEY, workspaceOpen); }, [workspaceOpen]);
  useEffect(() => { writeLocal(ROUTE_KEY, route); }, [route]);
  useEffect(() => { applyTheme(theme); writeTheme(theme); }, [theme]);
  useEffect(() => { applyColor(color); writeColor(color); }, [color]);
  useEffect(() => { writeShown('brain', showBrain); }, [showBrain]);
  useEffect(() => { writeShown('steps', showSteps); }, [showSteps]);
  useEffect(() => { writeLocal(WIDTH_KEY, wsWidth); }, [wsWidth]);
  useEffect(() => { writeLocal(SIDE_KEY, sideOpen); }, [sideOpen]);
  useEffect(() => { writeLocal(SIDE_WIDTH_KEY, sideWidth); }, [sideWidth]);
  // 窗口变了、右栏开合、拖宽之后重算左栏是不是只能滑出；主人存的开合偏好不动。
  useEffect(() => {
    const sync = () => { setNarrow(cramped(boardRef.current, workspaceOpen)); };
    sync();
    window.addEventListener('resize', sync);
    return () => { window.removeEventListener('resize', sync); };
  }, [workspaceOpen, sideWidth]);

  // ⌘K 每按一次加一：左栏和它摘掉 inert 在同一次提交里，聚焦交给左栏自己的 effect，等帧会落空或被打字抢走。
  const [searchAsk, setSearchAsk] = useState(0);
  const expandSide = () => { peekCancel(); if (narrow) setPeek(true); else { setSideOpen(true); setPeek(false); } };
  // 左栏上那颗钮：开着就收起，滑出来的就钉住。窄屏只能滑出，没有这颗钮。
  const sideToggle = narrow ? null : () => { setSideOpen(sideMode === 'peek'); setPeek(false); };

  return {
    workspaceOpen, setWorkspaceOpen, route, setRoute, theme, setTheme, color, setColor, showBrain, setShowBrain, showSteps, setShowSteps,
    sheetOpen, setSheetOpen, settingsAt, openSettingsAt, openSettings, newConv, setNewConv, newBot, setNewBot, bridge, setBridge,
    wsWidth, setWsWidth, setSideOpen, sideWidth, setSideWidth, peek, setPeek, peekSoon, peekCancel, sideMode, expandSide, sideToggle,
    searchAsk, askSearch: () => setSearchAsk(n => n + 1), backRef, commandRef,
  };
}
