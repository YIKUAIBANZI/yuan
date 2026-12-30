// 设置里要碰这台 Mac 的地方都经这个口子：真机实现各在 folder-pick.ts、mac-power.ts、mac-chrome.ts，测试和看板 e2e 用 fakeMac。
export type FolderPort = {
  /** 弹系统的选文件夹面板；主人取消了回 null。 */
  pick(): Promise<string | null>;
  /** 按名字在本机找文件夹，回绝对路径。 */
  find(name: string): Promise<string[]>;
};
export type PowerPort = {
  /** 登录后自启装没装。 */
  autostart(): boolean;
  setAutostart(on: boolean): void;
  /** 撑着不让 Mac 睡：hold 开始撑，release 放手，held 看现在撑没撑着。
   *  busy 是元在干活时撑，电池上也撑；plugged 是插着电就一直撑，拔了电照常睡。两种各管各的。 */
  hold(kind: AwakeKind): void;
  release(kind: AwakeKind): void;
  held(kind: AwakeKind): boolean;
};
export type AwakeKind = 'busy' | 'plugged';
/** 打开 Chrome 的扩展页，再在访达里选中这个文件夹：装扩展只差主人拖一下。 */
export type ChromePort = { install(dir: string): Promise<void> };
/** 用默认浏览器打开一个网址。 */
export type BrowserPort = { open(url: string): Promise<void> };
export type MacPort = { folders: FolderPort; power: PowerPort; chrome: ChromePort; browser: BrowserPort };

/** 内存里的假 Mac：pick 回 picks 里的下一个，find 在 found 里按名字查。 */
export function fakeMac(o: { picks?: (string | null)[]; found?: Record<string, string[]> } = {}): MacPort & { state: { autostart: boolean; held: boolean; plugged: boolean; installing?: string; opened: string[] } } {
  const state: ReturnType<typeof fakeMac>['state'] = { autostart: false, held: false, plugged: false, opened: [] };
  // state.held 是 busy 那种。
  const key = (kind: AwakeKind) => (kind === 'busy' ? 'held' : 'plugged');
  const picks = [...(o.picks ?? [])];
  return {
    state,
    chrome: { install: async (dir) => { state.installing = dir; } },
    browser: { open: async (url) => { state.opened.push(url); } },
    folders: { pick: async () => picks.shift() ?? null, find: async (name) => o.found?.[name] ?? [] },
    power: {
      autostart: () => state.autostart, setAutostart: (on) => { state.autostart = on; },
      hold: (kind) => { state[key(kind)] = true; }, release: (kind) => { state[key(kind)] = false; }, held: (kind) => state[key(kind)],
    },
  };
}
