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
/** 本机某个浏览器里的一个 Profile：app 是应用名，dir 是它的目录名。 */
export type ProfileAt = { app: string; dir: string };
export type ChromePort = {
  /** 打开扩展页，再在访达里选中这个文件夹：装扩展只差主人拖一下。不给 at 就是主人的 Chrome；给了先在那个 Profile 里打开 url，扩展页才会开在它里面。 */
  install(dir: string, at?: ProfileAt & { url: string }): Promise<void>;
  /** 用这个 Profile 打开一个网址；不给网址就是在后台把浏览器开起来，不抢到最前。 */
  open(at: ProfileAt, url?: string): Promise<void>;
};
/** 用默认浏览器打开一个网址。 */
export type BrowserPort = { open(url: string): Promise<void> };
export type MacPort = { folders: FolderPort; power: PowerPort; chrome: ChromePort; browser: BrowserPort };

/** 内存里的假 Mac：pick 回 picks 里的下一个，find 在 found 里按名字查。 */
export function fakeMac(o: { picks?: (string | null)[]; found?: Record<string, string[]> } = {}): MacPort & { state: { autostart: boolean; held: boolean; plugged: boolean; installing?: string; installingAt?: ProfileAt & { url: string }; opened: string[]; profiles: (ProfileAt & { url?: string })[] } } {
  const state: ReturnType<typeof fakeMac>['state'] = { autostart: false, held: false, plugged: false, opened: [], profiles: [] };
  // state.held 是 busy 那种。
  const key = (kind: AwakeKind) => (kind === 'busy' ? 'held' : 'plugged');
  const picks = [...(o.picks ?? [])];
  return {
    state,
    chrome: {
      install: async (dir, at) => { state.installing = dir; if (at) state.installingAt = at; },
      open: async (at, url) => { state.profiles.push({ ...at, ...(url && { url }) }); },
    },
    browser: { open: async (url) => { state.opened.push(url); } },
    folders: { pick: async () => picks.shift() ?? null, find: async (name) => o.found?.[name] ?? [] },
    power: {
      autostart: () => state.autostart, setAutostart: (on) => { state.autostart = on; },
      hold: (kind) => { state[key(kind)] = true; }, release: (kind) => { state[key(kind)] = false; }, held: (kind) => state[key(kind)],
    },
  };
}
