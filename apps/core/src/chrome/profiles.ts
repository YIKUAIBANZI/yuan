// 「元的浏览器」选了本机的一个 Profile 时：经扩展连到那个真 Profile，不复制、不改它的资料。
// 扩展不知道自己在哪个 Profile 里，所以在选中的 Profile 里打开 core 的一页，哪条线上看得到它就是哪条；认过一次就记下扩展的编号。
// 只认绑给选中 Profile 的那条线，没有就算没连上：换到别的 Profile 会用错账号。
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { BrowserProfileAction, BrowserResponse } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { BOARD_HOST } from '../pairing.ts';
import { splitId, type BrowserProfile, type Scan } from '../settings/browser-profiles.ts';
import type { ChromePort } from '../platform/index.ts';
import { getSetting, setSetting } from '../settings/store.ts';
import { ChromeDesk, EXTENSION_DIR } from './desk.ts';
import type { Lines, Link } from './link.ts';

type Status = NonNullable<NonNullable<BrowserResponse['profile']>['status']>;
/** 正在认的那一页。missing：找了一会儿没有，多半没装扩展；stale：在没编号的旧扩展那条线上看到了。 */
type Looking = { token: string; since: number; missing: boolean; stale: boolean };
type Core = { ledger: Pick<Ledger, 'db'>; chrome: ChromePort; port: () => number; log: (entry: { type: string; text: string }) => void };

const PATH = '/profile';
const PAGE = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>元</title><meta name="color-scheme" content="light dark"><body style="font:16px/1.6 system-ui;display:grid;place-items:center;height:90vh"><p>正在连接…没有自动关闭说明还没安装扩展，请回到元的设置中点击「安装」。</p></body></html>';

export class Profiles {
  readonly desk: ChromeDesk;
  private readonly scan: Scan;
  private readonly wait: { every: number; missing: number; giveUp: number; wake: number };
  private core: Core | undefined;
  private looking: Looking | undefined;
  private timer: NodeJS.Timeout | undefined;
  private waking: Promise<void> | undefined;
  private readonly changed = new Set<() => void>();

  /** wait：多久看一次、多久算没装扩展、多久不再认、后台开浏览器等多久，毫秒。 */
  constructor(lines: Lines, scan: Scan, wait: Partial<Profiles['wait']> = {}) {
    this.scan = scan;
    this.wait = { every: 1000, missing: 10_000, giveUp: 10 * 60_000, wake: 15_000, ...wait };
    this.desk = new ChromeDesk(lines, { yours: false, pick: (links) => this.bound(links), absent: () => this.absent(), wake: () => this.wake() });
    this.desk.onChange(() => this.tell());
    this.desk.onTask(() => this.tell());
  }

  /** core 起来时接上账本和这台电脑。 */
  start(core: Core): void { this.core = core; this.desk.repick(); }
  /** 账本随后就关，扩展那条线晚一步才断：断的时候别再去读它。 */
  close(): void { this.stopLooking(); this.core = undefined; this.desk.relay.close(); }
  /** 连没连上、谁在用、认到哪一步：有变化就叫。 */
  onChange(fn: () => void): void { this.changed.add(fn); }

  get value(): string | null { return this.core ? getSetting(this.core.ledger, 'browser.profile') ?? null : null; }
  /** 工具说明里的叫法，如「Chrome · 工作」；有人拿邮箱当 Profile 名，那种写目录名。 */
  get name(): string | null {
    const id = this.value;
    if (id === null) return null;
    const { group, dir } = splitId(id);
    const name = this.scan().find((p) => p.id === id)?.name.replace(/\s+/g, ' ') ?? dir;
    return `${group} · ${name.includes('@') ? dir : name}`;
  }
  has(id: string): boolean { return this.scan().some((p) => p.id === id); }

  /** 主人换了选的那个（设置已经存好）：前一个没认完的作废，重新挑线。 */
  switched(): void { this.stopLooking(); this.desk.repick(); }

  view(): NonNullable<BrowserResponse['profile']> {
    const found = this.scan();
    const { value } = this;
    const at = value === null ? undefined : found.find((p) => p.id === value);
    const gone = value !== null && !at ? { ...splitId(value), id: value } : undefined;
    return { label: 'Profile', value, refresh: '刷新列表',
      browsers: [...new Map([...found, ...(gone ? [gone] : [])].map((p) => [p.group, { name: p.group, bundle: p.bundle }])).values()],
      options: [{ id: null, label: '独立环境', note: '默认' }, ...found.map(({ id, name, group, email }) => ({ id, label: name, group, ...(email && { email }) })),
        ...(gone ? [{ id: gone.id, label: gone.dir, group: gone.group }] : [])],
      ...(value !== null && { status: this.status(at) }) };
  }

  /** 状态里那个按钮。浏览器打不开就抛原因。 */
  async act(action: BrowserProfileAction): Promise<void> {
    const at = this.selected();
    if (!at || !this.core) throw new Error('找不到这个 Profile');
    const { chrome } = this.core;
    // 点「安装」时那句步骤要一直在，不先闪一下「正在连接」。
    const token = this.look(action === 'install');
    const url = `http://${BOARD_HOST}:${this.core.port()}${PATH}/${token}`;
    try { await (action === 'install' ? chrome.install(EXTENSION_DIR, { app: at.app, dir: at.dir, url }) : chrome.open(at, url)); }
    catch (e) { this.stopLooking(); this.tell(); throw e; }
  }

  /** 用来认 Profile 的那一页；口令对不上的没有。 */
  page(token: string): string | undefined { return token === this.looking?.token ? PAGE : undefined; }

  private selected(): BrowserProfile | undefined { return this.scan().find((p) => p.id === this.value); }
  private links(): Record<string, string> { return this.core ? getSetting(this.core.ledger, 'browser.links') ?? {} : {}; }
  // 扩展后台重启时新线会先到、旧线还没断：取后来的。
  private bound(links: Link[]): Link | undefined {
    const { value } = this;
    const id = value === null ? undefined : this.links()[value];
    return id === undefined ? undefined : links.findLast((l) => l.id === id);
  }

  private status(at: BrowserProfile | undefined): Status {
    if (this.desk.connected) return this.desk.using === undefined ? { ok: true, text: '已连接' } : { ok: true, using: true, text: `正在使用：${this.desk.using}` };
    if (!at) return { ok: false, text: '找不到这个 Profile' };
    if (this.looking?.stale) return { ok: false, text: '扩展需要重新加载', hint: this.core?.chrome.reloadHint, action: { id: 'install', label: '打开扩展页' } };
    if (this.looking?.missing) return { ok: false, text: '未检测到扩展', hint: this.core?.chrome.installHint, install: true, action: { id: 'install', label: '安装' } };
    if (this.looking || this.waking) return { ok: false, busy: true, text: '正在连接' };
    return { ok: false, text: '未连接', action: { id: 'connect', label: '连接' } };
  }
  private absent(): string {
    return `元的浏览器选了「${this.name}」，现在没连上。告诉主人：到 设置 → 浏览器与电脑 →「元的浏览器」点「连接」。别换到主人别的浏览器去做；只查公开网页、不用登录的，可以用 browser 那台`;
  }

  /** 认过的 Profile 没开着：在后台开起来，等它的扩展连上来。没认过的不去开，开了也认不出。 */
  private wake(): Promise<void> {
    const at = this.selected();
    if (!this.core || !at || this.links()[at.id] === undefined) return Promise.resolve();
    const { chrome, log } = this.core;
    return this.waking ??= (async () => {
      this.tell();
      try {
        await chrome.open(at);
        for (const until = Date.now() + this.wait.wake; !this.desk.connected && Date.now() < until;) await sleep(200);
      } catch (e) { log({ type: 'browser_profile_open_failed', text: (e as Error).message }); }
      finally { this.waking = undefined; this.tell(); }
    })();
  }

  /** 开始认；已经在认同一个就沿用口令，之前开的那页也还算数。 */
  private look(missing: boolean): string {
    const { token, stale } = this.looking ?? { token: randomUUID(), stale: false };
    this.stopLooking();
    this.looking = { token, since: Date.now(), missing, stale };
    this.next();
    this.tell();
    return token;
  }
  private stopLooking(): void { clearTimeout(this.timer); this.looking = undefined; }
  private next(): void { this.timer = setTimeout(() => void this.find(), this.wait.every); }

  private async find(): Promise<void> {
    const { looking } = this;
    if (!looking) return;
    const seen = await Promise.all([...this.desk.lines.all].map(async (link) => {
      // 刚好断开的线问不出来，下一趟再看。
      const tabs = await link.call<{ id: number; url?: string }[]>('tabs.query', {}).catch(() => []);
      const pages = tabs.filter((t) => t.url?.endsWith(`${PATH}/${looking.token}`)).map((t) => t.id);
      return pages.length ? [{ link, pages, alone: tabs.length === pages.length }] : [];
    }));
    if (this.looking !== looking) return;
    const hits = seen.flat();
    const hit = hits.find((h) => h.link.id !== undefined);
    if (hit) {
      this.bind(hit.link);
      // 关掉最后一页，Chrome 会连扩展一起停掉，刚连上就断：没有别的页时留一页，换成新标签页。
      const [first, ...rest] = hit.pages;
      const close = hit.alone ? rest : hit.pages;
      if (hit.alone) void hit.link.call('tabs.update', first, { url: 'chrome://newtab/' }).catch(() => undefined);
      if (close.length) void hit.link.call('tabs.remove', close).catch(() => undefined);
      return;
    }
    const age = Date.now() - looking.since;
    const stale = hits.length > 0, missing = looking.missing || age >= this.wait.missing;
    if (age >= this.wait.giveUp || (this.desk.connected && missing)) { this.stopLooking(); this.tell(); return; }
    this.next();
    if (stale !== looking.stale || missing !== looking.missing) { Object.assign(looking, { stale, missing }); this.tell(); }
  }

  /** 一份扩展只在一个 Profile 里：以前绑在别处的是认错了，去掉。 */
  private bind(link: Link): void {
    const { core, value } = this;
    this.stopLooking();
    if (!core || value === null || link.id === undefined) return;
    const others = Object.entries(this.links()).filter(([, id]) => id !== link.id);
    setSetting(core.ledger, 'browser.links', { ...Object.fromEntries(others), [value]: link.id });
    this.desk.repick();
    this.tell();
  }

  private tell(): void { for (const fn of this.changed) fn(); }
}
