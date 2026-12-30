// 经扩展用主人的浏览器：认得他开着哪些标签页，接手他点名的那页，自己开的页在后台收进一个以这件事命名的标签组。
// 一轮说完话就收拾：自己开的关掉（点名留着的除外），他的页放开、原样留在原处。
// 一次只给一轮用：两轮各开各的会抢同一个「当前页」。
// 有两台：「你的 Chrome」用先连上的那条线，断了换下一条；「元的浏览器」选了 Profile 时只用那个 Profile 的线（profiles.ts）。
import { fileURLToPath } from 'node:url';
import { Hand } from './hand.ts';
import { Lines, type Link } from './link.ts';
import { Relay } from './relay.ts';

/** 扩展在仓库里的位置，主人把这个文件夹拖进 Chrome。 */
export const EXTENSION_DIR = fileURLToPath(new URL('../../../chrome', import.meta.url));
const COLOR = 'purple';

type Tab = { id: number; windowId: number; groupId: number; active: boolean; title?: string; url?: string; pendingUrl?: string; discarded?: boolean; lastAccessed?: number; width?: number; height?: number };
export type OpenTab = { id: number; title: string; url: string; group?: string; looking: boolean; mine: boolean };
type Task = { turn: string; title: string; group?: number; mine: Set<number>; keep: Set<number>; stopped?: boolean };

/** 说给模型听的「这一步没做成」：原样给它，不当成网页出错。 */
export class Refusal extends Error {}

export type DeskOptions = {
  /** 是不是「你的 Chrome」那台。 */
  yours: boolean;
  /** 用哪条线；没有合适的就算没连上。 */
  pick: (links: Link[]) => Link | undefined;
  /** 没连上时说给模型听的那句。 */
  absent: () => string;
  /** 没连上时先试着连一次；连不上也照常返回。 */
  wake?: () => Promise<void>;
};
const YOURS: DeskOptions = { yours: true, pick: (links) => links[0],
  absent: () => '主人的 Chrome 没开着，或者没装元的扩展（设置 → 浏览器与电脑）。主人没点名用它就换元的浏览器；点了名的，有 list_browsers 就改用那套，没有就照实告诉他' };

export class ChromeDesk {
  readonly lines: Lines;
  readonly yours: boolean;
  readonly relay: Relay;
  private readonly o: DeskOptions;
  private line: Link | undefined;
  private readonly link: Pick<Link, 'call'> = { call: (...args) => this.line?.call(...args) ?? Promise.reject(new Error('Chrome 那头没连上')) };
  private readonly changed = new Set<() => void>();
  private readonly tasked = new Set<() => void>();
  private task: Task | undefined;
  /** 上次列出来的：编号 → 网址。只认列过的，页面变了也看得出来。 */
  private listed = new Map<number, string>();
  /** 每扇窗主人正看着哪页：点链接弹出的新页会抢到最前，要切回去。 */
  private readonly looking = new Map<number, number>();
  /** 一次操作当中弹出来的新页；opening 是当前页刚说要开、还没见着的。 */
  private popped: number[] | undefined;
  private opening = 0;

  constructor(lines = new Lines(), o: DeskOptions = YOURS) {
    this.lines = lines;
    this.o = o;
    this.yours = o.yours;
    this.relay = new Relay(this.link, new Hand(this.link));
    lines.listen({ event: (link, method, params) => { if (link === this.line) this.event(method, params); }, changed: () => this.repick() });
  }

  get connected(): boolean { return this.line !== undefined; }
  /** 正在用这台的那件事的名字。 */
  get using(): string | undefined { return this.task?.title; }
  /** 连上、断开、换了一条线。 */
  onChange(fn: () => void): void { this.changed.add(fn); }
  /** 有一轮开始用、用完了。 */
  onTask(fn: () => void): void { this.tasked.add(fn); }

  /** 线有变化，或该用哪条变了：重新挑。换了线，那边接着的页、列过的编号都作废。 */
  repick(): void {
    const line = this.o.pick([...this.lines.all]);
    if (line === this.line) return;
    if (this.line) { void this.relay.drop(); this.task = undefined; this.listed.clear(); this.looking.clear(); }
    this.line = line;
    if (line) void line.call<Tab[]>('tabs.query', { active: true }).then((tabs) => { for (const t of tabs) this.looking.set(t.windowId, t.id); }, () => undefined);
    for (const fn of this.changed) fn();
  }

  urlOf(id: number): string | undefined { return this.listed.get(id); }

  /** 只列网页：设置页、扩展页接不了。最近看过的在前。 */
  async tabs(): Promise<OpenTab[]> {
    await this.ready();
    const tabs = await this.link.call<Tab[]>('tabs.query', {});
    // 一扇窗都没开时，后面这两问 Chrome 直接报错。
    const [groups, front] = tabs.length ? await Promise.all([this.link.call<{ id: number; title?: string }[]>('tabGroups.query', {}),
      this.link.call<Tab[]>('tabs.query', { active: true, lastFocusedWindow: true })]) : [[], []];
    const titles = new Map(groups.map((g) => [g.id, g.title]));
    const pages = tabs.filter((t) => /^https?:/.test(t.url ?? '')).sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
    this.listed = new Map(pages.map((t) => [t.id, t.url as string]));
    return pages.map((t) => {
      const group = titles.get(t.groupId);
      return { id: t.id, title: t.title ?? '', url: t.url as string, ...(group && { group }), looking: front[0]?.id === t.id, mine: this.task?.mine.has(t.id) === true };
    });
  }

  /** 后台新开一页空白页并接上，收进这件事的组；网址由调用方接着打开。 */
  async open(turn: string, title: string): Promise<number> {
    await this.ready();
    const task = this.take(turn, title);
    // 一扇窗都没有时 Chrome 不肯直接开标签页。
    const windows = await this.link.call<{ id: number }[]>('windows.getAll', { windowTypes: ['normal'] });
    const tab = windows.length ? await this.link.call<Tab>('tabs.create', { url: 'about:blank', active: false })
      : (await this.link.call<{ tabs: [Tab] }>('windows.create', { url: 'about:blank', focused: false })).tabs[0];
    task.mine.add(tab.id);
    await this.gather(task, tab);
    await this.relay.show(tab.id);
    return tab.id;
  }

  /** 接手一页：他的页不挪位置；这件事里自己开过的也从这里切回去。 */
  async use(turn: string, title: string, id: number): Promise<void> {
    await this.ready();
    const task = this.take(turn, title);
    const tab = await this.link.call<Tab>('tabs.get', id).catch(() => undefined);
    if (!tab || (!task.mine.has(id) && tab.url !== this.listed.get(id))) throw new Refusal('这一页关了或者换了网址，重新 tabs 列一遍');
    // 省内存收起来的页没有内容，先叫醒。
    if (tab.discarded) await this.link.call('tabs.reload', id);
    await this.relay.show(id);
    // 叫醒之后还没露过面的页没有大小，点哪都算「在视口外」：先借它那扇窗里正看着那页的，放开时自己还原。
    if (!tab.width) {
      const [front] = await this.link.call<Tab[]>('tabs.query', { active: true, windowId: tab.windowId });
      await this.link.call('debugger.sendCommand', { tabId: id }, 'Emulation.setDeviceMetricsOverride', { width: front?.width, height: front?.height, deviceScaleFactor: 0, mobile: false });
    }
  }

  keep(turn: string, ids: number[]): number[] {
    if (this.task?.turn !== turn) return [];
    const { mine, keep } = this.task;
    const kept = ids.filter((id) => mine.has(id));
    for (const id of kept) keep.add(id);
    return kept;
  }

  /** 做一步页面操作；当中弹出来的新页一起回，收进组、不抢主人正看着的那页。 */
  async act<T>(turn: string, step: () => Promise<T>): Promise<{ result: T; popped: number[] }> {
    await this.ready();
    if (this.task?.stopped && this.task.turn === turn) throw new Refusal(STOPPED);
    if (this.task?.turn !== turn || this.relay.tabId === undefined) throw new Refusal('还没接着哪一页：先 tabs 看看，再 use_tab 或 open_tab');
    const popped: number[] = this.popped = [];
    this.opening = 0;
    try { return { result: await step(), popped }; } finally { this.popped = undefined; }
  }

  /** 这一轮说完了：放开当前页，自己开的关掉，点名留着的归主人。 */
  async end(turn: string): Promise<void> {
    const task = this.task;
    if (task?.turn !== turn) return;
    this.task = undefined;
    this.tell();
    await this.relay.drop();
    const close = [...task.mine].filter((id) => !task.keep.has(id));
    if (close.length && this.connected) await this.link.call('tabs.remove', close);
  }

  close(): void { this.lines.close(); this.relay.close(); }

  private async ready(): Promise<void> {
    if (!this.connected) await this.o.wake?.();
    if (!this.connected) throw new Refusal(this.o.absent());
  }

  private tell(): void { for (const fn of this.tasked) fn(); }

  private take(turn: string, title: string): Task {
    if (this.task && this.task.turn !== turn) throw new Refusal(`另一段对话正在用${this.yours ? '主人的 Chrome' : '元的浏览器'}（${this.task.title}），等它做完再来`);
    if (this.task?.stopped) throw new Refusal(STOPPED);
    if (this.task) return this.task;
    this.task = { turn, title, mine: new Set(), keep: new Set() };
    this.tell();
    return this.task;
  }

  // 主人中途拆了组，编号就作废了：重新建一个。
  private async gather(task: Task, tab: Tab): Promise<void> {
    if (task.group !== undefined && await this.link.call('tabs.group', { groupId: task.group, tabIds: [tab.id] }).then(() => true, () => false)) return;
    task.group = await this.link.call<number>('tabs.group', { tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
    await this.link.call('tabGroups.update', task.group, { title: task.title, color: COLOR });
  }

  private event(method: string, params: unknown[]): void {
    if (method === 'debugger.onEvent') {
      // 不转给 Playwright：它会等那个新页出现，可它只看得见当前这一页，白等到超时。
      if (params[1] === 'Page.windowOpen') { if ((params[0] as { tabId?: number }).tabId === this.relay.tabId) this.opening++; return; }
      this.relay.event(...params as Parameters<Relay['event']>);
      return;
    }
    if (method === 'debugger.onDetach') {
      const [{ tabId }, reason] = params as [{ tabId?: number }, string];
      if (tabId !== this.relay.tabId) return;
      this.relay.forget();
      // 他在 Chrome 那条「正在调试」上点了取消，就是叫停这一轮。
      if (reason === 'canceled_by_user' && this.task) this.task.stopped = true;
      return;
    }
    if (method === 'tabs.onActivated') { const [at] = params as [{ tabId: number; windowId: number }]; this.looking.set(at.windowId, at.tabId); return; }
    if (method === 'tabs.onRemoved') { const [id] = params as [number]; this.task?.mine.delete(id); return; }
    if (method === 'tabs.onCreated') this.adopt((params as [Tab])[0]);
  }

  // 只认操作当中、当前页自己说了要开的：他自己开的新页不碰。
  // 不看 openerTabId：从后台页点开的，Chrome 记成主人正看着的那页。
  private adopt(tab: Tab): void {
    const { task, popped } = this;
    if (!task || !popped || !this.opening) return;
    this.opening--;
    popped.push(tab.id);
    task.mine.add(tab.id);
    const before = this.looking.get(tab.windowId);
    // 等那一下点击有了回音再切：早了 Chrome 把它晾着，要卡到超时。
    if (tab.active && before !== undefined && before !== this.relay.tabId) void this.relay.idle().then(() => this.link.call('tabs.update', before, { active: true })).catch(() => undefined);
    void this.gather(task, tab).catch(() => undefined);
  }
}

const STOPPED = '主人在 Chrome 里叫停了，这一轮别再动他的浏览器，照实告诉他停在哪一步';
