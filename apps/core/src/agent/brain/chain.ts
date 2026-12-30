// 降级链：按主人挑的大脑和先后一家家试（配置文件那家含备用档，主人加的 API 模型各算一家），所有渠道共用。
// CLI 限流、登录失效、起不来就记"倒下"，后面的轮跳过它（一家不剩时照问）；每 15 分钟探一次，好了或答上一轮就切回。API 那几家不记倒下，每轮照试。
import type Database from 'better-sqlite3';
import type { BotBrain, BrainModelPrefs, BrainModelView, LinkMode, Via } from '@yuan/shared';
import { getSetting, setSetting } from '../../settings/store.ts';
import type { SettingValues } from '../../settings/store.ts';
import { agentOf } from './catalog.ts';
import type { BrainFailure, BrainId, BrainProvider } from './types.ts';

export const HEALTH_EVERY_MS = 15 * 60_000;
/** 这几类换下一家并记倒下；超时也直接换，但不记倒下（慢一轮不代表这家坏了）。 */
export const SWITCH_NOW: ReadonlySet<BrainFailure> = new Set(['rate_limit', 'auth', 'spawn']);

export type Link = { brain: BrainProvider; model: string; effort?: string; provider: string };
export type Pick = { model: string; effort: string | null };
export type CliId = BrainId;
/** 连上的本机 agent：id → 它的 provider。连上加一家，断开关掉删掉。 */
export type CliBrains = Record<BrainId, BrainProvider>;
/** 本机 agent 以外只有配置文件那家和主人加的 API 模型。 */
export const isCli = (id: BrainId): boolean => id !== 'deepseek' && !id.startsWith('api-');

/** 型号按主人拖过的先后排，没拖过的按它自己报的排在后面；标上关掉的和常用的。上游标为 hidden 的型号未手动配置前默认关闭。 */
export function arrange(models: BrainModelView[], prefs: BrainModelPrefs | undefined): BrainModelView[] {
  if (!prefs) return models.map((m) => m.hidden ? { ...m, off: true as const } : m);
  const rank = (m: BrainModelView) => { const i = prefs.order.indexOf(m.id); return i < 0 ? prefs.order.length + models.indexOf(m) : i; };
  return [...models].sort((a, b) => rank(a) - rank(b))
    .map((m) => {
      const off = prefs.off.includes(m.id) || (m.hidden === true && !prefs.order.includes(m.id));
      return { ...m, ...(off && { off: true as const }), ...(prefs.starred.includes(m.id) && { starred: true as const }) };
    });
}
/** 一家 CLI 在看板上的默认：主人选过的，没选过就是开着的第一个；shown 是 arrange 过的。一个开着的都没有就没有。 */
export function defaultPick(saved: Pick | undefined, shown: BrainModelView[]): Pick | undefined {
  const first = shown.find((m) => !m.off);
  return first && (saved ?? { model: first.id, effort: first.defaultEffort ?? null });
}
/** 本机装了哪些 agent、怎么造一家；start.ts 给真的，测试给假的。make 不认得的返回 undefined。
 * path：这家扫到的可执行文件；find：在找 agent 的那几个目录里找一个命令（主人填的命令、npx、uvx）。 */
export type AgentShelf = { installed(): BrainId[]; rescan(): void; make(id: BrainId): BrainProvider | undefined;
  path(id: BrainId): string | undefined; find(command: string): string | undefined };
const NO_SHELF: AgentShelf = { installed: () => [], rescan: () => {}, make: () => undefined, path: () => undefined, find: () => undefined };
/** 模型页的先后次序：连上的各家，含停用的；工人表也按它排。当大脑的几家另见 BrainChain.chain。 */
export const brainOrder = (db: Database.Database): BrainId[] =>
  (db.prepare('SELECT brain FROM brain_order ORDER BY position').all() as { brain: BrainId }[]).map((r) => r.brain);
/** 两条路都有的 agent 主人选的连接方式；没选过是 auto。DualBrain 每轮现读，改了下一轮就生效。 */
export const linkModeOf = (db: Database.Database, id: BrainId): LinkMode =>
  (db.prepare('SELECT mode FROM brain_links WHERE brain = ?').get(id) as { mode: LinkMode } | undefined)?.mode ?? 'auto';

export class BrainChain {
  readonly brains: CliBrains;
  readonly shelf: AgentShelf;
  private readonly db: Database.Database;
  private readonly down = new Map<BrainId, BrainFailure>();
  /** 每个渠道上一轮实际是谁回的；只在内存里，重启后第一轮不记切回。 */
  private readonly current = new Map<Via, BrainId>();
  private readonly timer: NodeJS.Timeout;
  /** 掉线、切换、恢复都要让看板重拉，模型页的记录才跟得上。worse：这次是往坏里变，不是重试的由头。 */
  private readonly changed: (worse?: boolean) => void;
  /** 元每轮先探登录要起子进程（0.2–0.9 秒）：探到登着的记到几点，期间不再探；没答成就忘。
   * 放在这里是为了看板每次重探各家时一起忘掉：换连接方式、登录、重新检测、装上原生命令行都会走那一下。 */
  readonly loggedIn = new Map<BrainId, number>();
  /** brains 是注入的（测试的替身），同名的盖过 shelf 造的；先后次序里其余的 agent 由 shelf 造。 */
  constructor(db: Database.Database, brains: CliBrains, changed: (worse?: boolean) => void = () => {}, shelf: AgentShelf = NO_SHELF) {
    this.db = db; this.changed = changed; this.shelf = shelf;
    this.brains = { ...brains };
    for (const id of this.order()) {
      const brain = isCli(id) && !this.brains[id] ? shelf.make(id) : undefined;
      if (brain) this.brains[id] = brain;
    }
    this.timer = setInterval(() => { void this.tick(); }, HEALTH_EVERY_MS);
    this.timer.unref();
  }
  /** 主人在这家自己的页里选过的模型和档位：这家的默认，当工人、当大脑都用。 */
  pick(id: BrainId): Pick | undefined {
    return this.db.prepare('SELECT model, effort FROM brain_picks WHERE brain = ?').get(id) as Pick | undefined;
  }
  setPick(id: BrainId, p: Pick): void {
    this.db.prepare(`INSERT INTO brain_picks(brain, model, effort, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(brain) DO UPDATE SET model = excluded.model, effort = excluded.effort, updated_at = excluded.updated_at`)
      .run(id, p.model, p.effort, new Date().toISOString());
  }
  /** 这家当大脑时专门挑的；没挑过就跟默认走。 */
  brainPick(id: BrainId): Pick | undefined { return getSetting({ db: this.db }, 'brain.picks')?.[id]; }
  /** p 不给是清掉，回到跟默认走。 */
  setBrainPick(id: BrainId, p?: Pick): void {
    const all = { ...getSetting({ db: this.db }, 'brain.picks') };
    if (p) all[id] = p; else Reflect.deleteProperty(all, id);
    setSetting({ db: this.db }, 'brain.picks', all);
  }
  /** 主人停用的：留在页上，不进降级链、不当工人。 */
  isOff(id: BrainId): boolean { return (getSetting({ db: this.db }, 'brain.off') ?? []).includes(id); }
  setOff(id: BrainId, off: boolean): void {
    const rest = (getSetting({ db: this.db }, 'brain.off') ?? []).filter((x) => x !== id);
    setSetting({ db: this.db }, 'brain.off', off ? [...rest, id] : rest);
    this.changed();
  }
  /** 本机 agent 给主人看的名字：改过的，没改过就是本名。 */
  label(id: BrainId): string | undefined { return getSetting({ db: this.db }, 'brain.labels')?.[id] ?? agentOf(id)?.label; }
  setLabel(id: BrainId, label: string): void { this.setEntry('brain.labels', id, label || undefined); }
  modelPrefs(id: BrainId): BrainModelPrefs | undefined { return getSetting({ db: this.db }, 'brain.models')?.[id]; }
  setModelPrefs(id: BrainId, prefs: BrainModelPrefs): void { this.setEntry('brain.models', id, prefs); }
  private setEntry<K extends 'brain.labels' | 'brain.models'>(key: K, id: BrainId, value: SettingValues[K][string] | undefined): void {
    const all = { ...getSetting({ db: this.db }, key) };
    if (value === undefined) Reflect.deleteProperty(all, id); else all[id] = value;
    setSetting({ db: this.db }, key, all as SettingValues[K]);
  }
  /** 断开、移除时一起忘掉：停用、显示名、型号偏好、大脑里的位置。没记过的不写，免得设置流水里多一堆空改动。 */
  forget(id: BrainId): void {
    if (this.isOff(id)) this.setOff(id, false);
    const saved = getSetting({ db: this.db }, 'brain.chain');
    if (saved?.includes(id)) setSetting({ db: this.db }, 'brain.chain', saved.filter((x) => x !== id));
    if (getSetting({ db: this.db }, 'brain.labels')?.[id] !== undefined) this.setEntry('brain.labels', id, undefined);
    if (this.modelPrefs(id)) this.setEntry('brain.models', id, undefined);
  }
  /** 这家的定义换了（主人改了命令、更新了版本）：连着的话按新定义重造，旧进程关掉。 */
  async remake(id: BrainId): Promise<void> {
    const old = this.brains[id] as BrainProvider | undefined;
    const brain = old && this.shelf.make(id);
    if (!old || !brain) return;
    this.brains[id] = brain; this.down.delete(id);
    await old.close();
    this.changed();
  }
  order(): BrainId[] { return brainOrder(this.db); }
  /** 当大脑的几家和先后：主人挑的里面连着、没停用的。从没挑过就把当时的先后次序（去掉停用的，和配置文件里没写模型的那个占位）记成他挑的。 */
  chain(): BrainId[] {
    const order = this.order();
    let saved = getSetting({ db: this.db }, 'brain.chain');
    if (!saved) { saved = order.filter((id) => !this.isOff(id) && (id !== 'deepseek' || this.configModel)); setSetting({ db: this.db }, 'brain.chain', saved); }
    return saved.filter((id) => order.includes(id) && !this.isOff(id));
  }
  setChain(ids: BrainId[]): void { setSetting({ db: this.db }, 'brain.chain', ids); this.changed(); }
  /** 配置文件里没写模型时为 false：次序里的那一家只是占位。 */
  configModel = true;
  /** 当大脑的几家里真接着东西的：配置文件那家写了模型，本机 agent 连着。 */
  ready(): BrainId[] { return this.chain().filter((x) => x === 'deepseek' ? this.configModel : !isCli(x) || this.brains[x] !== undefined); }
  /** 新连上的一家不自动当大脑，除非一个能用的大脑都没有：那就它顶上。 */
  adopt(id: BrainId): void {
    if (this.ready().length) return;
    setSetting({ db: this.db }, 'brain.chain', [...(getSetting({ db: this.db }, 'brain.chain') ?? []).filter((x) => x !== id), id]);
  }
  isDown(id: BrainId): BrainFailure | undefined { return this.down.get(id); }
  /** 连上一家：排到最后，当不当大脑主人自己挑。本机 agent 现造一个；配置文件那家只是回到次序里。不行就返回给主人看的那句。 */
  connect(id: BrainId): string | undefined {
    this.chain();
    if (id !== 'deepseek') {
      if (!isCli(id)) return '不是本机 agent';
      if (this.brains[id]) return '已连接';
      if (!this.shelf.installed().includes(id)) return '本机没找到';
      const brain = this.shelf.make(id);
      if (!brain) return '接不了';
      this.brains[id] = brain;
    } else if (this.order().includes(id)) return '已连接';
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM brain_order WHERE brain = ?').run(id);
      this.db.prepare('INSERT INTO brain_order(brain, position) VALUES (?, (SELECT COALESCE(MAX(position), -1) + 1 FROM brain_order))').run(id);
    })();
    this.adopt(id);
    this.changed();
    return undefined;
  }
  /** 断开：从先后次序拿掉，选过的模型（默认的和当大脑专门挑的）和连接方式一起忘掉，本机 agent 的进程关掉。配置文件那家只是不再轮到，配置不动。 */
  async disconnect(id: BrainId): Promise<string | undefined> {
    const brain = this.brains[id] as BrainProvider | undefined;
    if (id === 'deepseek' ? !this.order().includes(id) : !isCli(id) || !brain) return '未连接';
    Reflect.deleteProperty(this.brains, id); this.down.delete(id);
    this.db.transaction(() => {
      for (const table of ['brain_order', 'brain_picks', 'brain_links']) this.db.prepare(`DELETE FROM ${table} WHERE brain = ?`).run(id);
      if (this.brainPick(id)) this.setBrainPick(id);
      this.forget(id);
    })();
    await brain?.close();
    this.changed();
    return undefined;
  }
  linkMode(id: BrainId): LinkMode { return linkModeOf(this.db, id); }
  setLinkMode(id: BrainId, mode: LinkMode): void {
    if (mode === 'auto') this.db.prepare('DELETE FROM brain_links WHERE brain = ?').run(id);
    else this.db.prepare('INSERT INTO brain_links(brain, mode) VALUES (?, ?) ON CONFLICT(brain) DO UPDATE SET mode = excluded.mode').run(id, mode);
    this.changed();
  }

  /** 这一轮按主人挑的大脑和先后试；所有渠道共用一条。首选是排第一、元这里有的那家，倒下了也还是它（好了要切回）。
   * api 是走 API 的各家这一轮的 Link（配置文件那家可能带备用档）；没有的（没密钥、没配）就不算在场。
   * bot 挑了一家且这一轮在场（连着、没停用，走 API 的要真有 Link；不必是元的大脑）：这家排第一当首选，其余照元的；own 为真。不在场就照跟元办。 */
  async links(api: ReadonlyMap<BrainId, Link[]>, bot?: BotBrain | null): Promise<{ preferred: BrainId; links: Link[]; own: boolean }> {
    const here = (id: BrainId) => isCli(id) ? this.brains[id] !== undefined : api.has(id);
    let ids = this.chain().filter(here);
    const own = bot && this.order().includes(bot.brain) && !this.isOff(bot.brain) && here(bot.brain) && (isCli(bot.brain) || api.get(bot.brain)?.length) ? bot : undefined;
    if (own) ids = [own.brain, ...ids.filter((id) => id !== own.brain)];
    const linkOf = (id: BrainId) => this.link(id, id === own?.brain ? own : undefined);
    const out: Link[] = [];
    for (const id of ids) {
      if (!isCli(id)) { out.push(...api.get(id) ?? []); continue; }
      if (this.down.has(id)) continue;
      const link = await linkOf(id);
      if (link) out.push(link);
    }
    // 一家都不剩就照问倒下的：探活十五分钟才一次，次序里只有一家时跳过它，这段时间就没人答了。
    if (!out.length) for (const id of ids) if (this.down.has(id)) { const link = await linkOf(id); if (link) out.push(link); }
    return { preferred: ids[0] ?? 'deepseek', links: out, own: own !== undefined };
  }
  /** 一家 CLI 这一轮用哪个模型档位：当大脑专门挑的，没有就用这家的默认；都没选过就用快档：前台要的是先开口，列表第一个往往是最重的。
   * bot 挑的：点了型号用它；没点就用这家的默认，不看元当大脑专门挑的。 */
  async link(id: CliId, bot?: BotBrain): Promise<Link | undefined> {
    const brain = this.brains[id] as BrainProvider | undefined;
    if (!brain) return undefined;
    const p = bot ? (bot.model !== null ? { model: bot.model, effort: bot.effort } : this.pick(id)) : this.brainPick(id) ?? this.pick(id);
    if (p) return { brain, model: p.model, ...(p.effort !== null && { effort: p.effort }), provider: id };
    // 列不出模型就当这家不在，接着往下排。
    const off = this.modelPrefs(id)?.off ?? [];
    // 列不出来就当这一家没有型号；原因由各家自己记。
    const models = (await brain.listModels().catch(() => [])).filter((x) => !off.includes(x.id));
    const m = (id === 'claude' ? models.find((x) => /sonnet/i.test(x.id) || /sonnet/i.test(x.label)) : undefined) ?? models[0];
    if (!m) return undefined;
    // 报不出模型的 agent 只有一个空 id 的「默认」：不设模型，用它自己配的。
    return { brain, model: m.id, ...(m.efforts.includes('low') && { effort: 'low' }), provider: id };
  }
  fell(id: BrainId, failure: BrainFailure): void { if (isCli(id)) { this.down.set(id, failure); this.changed(true); } }
  logSwitch(channel: Via, turnId: string | null, from: BrainId, to: BrainId, reason: string): void {
    this.db.prepare('INSERT INTO brain_switches(at, channel, turn_id, from_brain, to_brain, reason) VALUES (?, ?, ?, ?, ?, ?)')
      .run(new Date().toISOString(), channel, turnId, from, to, reason);
    this.changed(reason !== 'recovered');
  }
  /** 一轮答完：首选回来了就记一笔切回；倒下的答上来了就不再算倒下。 */
  answered(channel: Via, turnId: string, by: BrainId, preferred: BrainId): void {
    const prev = this.current.get(channel);
    if (prev !== undefined && prev !== by && by === preferred) this.logSwitch(channel, turnId, prev, by, 'recovered');
    this.current.set(channel, by);
    this.up(by);
  }
  /** 答上来了就不再算倒下。bot 按自己挑的那家答的轮只走这一半：不碰渠道上一轮是谁，不然元和 bot 来回聊会刷出假的切回。 */
  up(by: BrainId): void { if (this.down.delete(by)) this.changed(); }
  async tick(): Promise<void> {
    for (const id of [...this.down.keys()]) {
      const brain = isCli(id) ? this.brains[id] as BrainProvider | undefined : undefined;
      if (brain && (await brain.health()).ok) { this.down.delete(id); this.changed(); }
    }
  }
  /** 关掉各家活着的会话进程；大脑照旧挂着，下一轮按需起新进程。 */
  async closeSessions(): Promise<void> { await Promise.all(Object.values(this.brains).map((b) => b.close())); }
  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.closeSessions();
  }
}
