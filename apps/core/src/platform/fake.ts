import type { AwakeKind, DesktopPort, InstalledBrowser, ProfileAt } from './types.ts';
import { INSTALL_HINT, RELOAD_HINT } from './mac/chrome.ts';

type State = {
  autostart: boolean; held: boolean; plugged: boolean; installing?: string; installingAt?: ProfileAt & { url: string };
  /** 用默认浏览器打开过的网址、在文件管理器里打开或选中过的路径。 */
  opened: string[]; shown: string[]; profiles: (ProfileAt & { url?: string })[];
};
/** 内存里的假电脑，测试和看板 e2e 用：pick 回 picks 里的下一个，find 在 found 里按名字查。 */
export function fakeDesktop(o: { picks?: (string | null)[]; found?: Record<string, string[]>; browsers?: InstalledBrowser[] } = {}): DesktopPort & { state: State } {
  const state: State = { autostart: false, held: false, plugged: false, opened: [], shown: [], profiles: [] };
  // state.held 是 busy 那种。
  const key = (kind: AwakeKind) => (kind === 'busy' ? 'held' : 'plugged');
  const picks = [...(o.picks ?? [])];
  return {
    state,
    chrome: {
      installed: () => o.browsers ?? [], channel: () => 'chrome', installHint: INSTALL_HINT, reloadHint: RELOAD_HINT,
      install: async (dir, at) => { state.installing = dir; if (at) state.installingAt = at; },
      open: async (at, url) => { state.profiles.push({ ...at, ...(url && { url }) }); },
    },
    open: { url: async (url) => { state.opened.push(url); }, folder: async (path) => { state.shown.push(path); }, reveal: async (path) => { state.shown.push(path); } },
    folders: { pick: async () => picks.shift() ?? null, find: async (name) => o.found?.[name] ?? [] },
    power: {
      autostart: () => state.autostart, setAutostart: (on) => { state.autostart = on; },
      hold: (kind) => { state[key(kind)] = true; }, release: (kind) => { state[key(kind)] = false; }, held: (kind) => state[key(kind)],
    },
  };
}
