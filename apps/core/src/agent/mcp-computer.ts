// core 自带的「电脑操控」：读应用的界面元素、截窗口、点、贴字、按键，也管主人点了名的他自己的浏览器。都在后台做，不动主人的鼠标；要系统权限，所以默认关。
// 应用直接用，主人放进「先问我」的进去时问一次。中间只为往外发和花钱停：点之前看底下写着什么，像「发送」「付款」就出卡；
// 读不出字的、按回车的听元照界面说（effect），它也拿不准才问。
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserSites, ComputerApp } from '@yuan/shared';
import { buildHelper, helperOf, type Helper } from '../computer/helper.ts';
import { hostOf, siteOf } from './mcp-browser.ts';
import { actionFloor, DECLARED, type Effect, type GateCategory } from './mcp-gate.ts';
import type { Always, Builtin, Guard } from './mcp.ts';

const SERVER = fileURLToPath(new URL('../computer/server.ts', import.meta.url));

/** 闸门要现问的：应用名（卡上给主人看），坐标（窗口里的点）底下那个元素的字（角色加标题、描述、值；查不到是空）。closeMenu 把右键菜单关掉：它开着时点哪儿查到的都是它。 */
export type Look = { name(bundle: string): string; closeMenu(bundle: string): void; probe(bundle: string, window: string, x?: number, y?: number): string };

// 闸门是同步的，只能同步跑助手；两样都在一两百毫秒内。
export function lookWith(helper: Helper): Look {
  const [command, ...prefix] = helper as [string, ...string[]];
  const run = (args: string[]) => spawnSync(command, [...prefix, ...args], { encoding: 'utf8', timeout: 5_000 }).stdout?.trim() ?? '';
  return { closeMenu: (bundle) => { run(['context-close', bundle]); }, name: (bundle) => run(['name', bundle]) || bundle, probe: (bundle, window, x, y) => run(['probe', bundle, window, ...(x === undefined ? [] : [String(x), String(y)])]) };
}

export const computerTools = new Set(['open_app', 'list_apps', 'list_browsers', 'open_url', 'list_windows', 'ui_tree', 'screenshot', 'zoom', 'click_element', 'type_into', 'click', 'key', 'type_text', 'scroll', 'drag', 'read_menu', 'pick_menu', 'hand_over_files']);

function readProbe(raw: string) {
  if (!raw) return;
  try {
    const p = JSON.parse(raw) as { label: string; target: string; fingerprint: string } | { panel: true };
    if ('panel' in p) return p;
    if (typeof p?.label === 'string' && p.target && p.fingerprint) return p;
  } catch { return; }
}

/** 先问我的应用：现读，主人在进门卡上点「始终允许」就拿掉。 */
export type AppList = { list(): ComputerApp[]; allow(bundle: string): void };

const KEYS: Record<string, string> = { cmd: '⌘', command: '⌘', meta: '⌘', shift: '⇧', alt: '⌥', option: '⌥', ctrl: '⌃', control: '⌃', return: '回车', enter: '回车', space: '空格' };
const keysOf = (combo: string) => combo.replace(/\+\+$/, '+＋').split('+').map((k) => KEYS[k.toLowerCase()] ?? (k.length === 1 ? k.toUpperCase() : k)).join('');
const cut = (s: unknown) => (String(s).length > 40 ? `${String(s).slice(0, 40)}…` : String(s));

/** 卡上怎么说这一步。 */
function sayOf(tool: string, name: string, a: Record<string, unknown>, snapshot: string | undefined, toName = name): string {
  if (tool === 'open_app') return `打开${name}`;
  if (tool === 'drag') {
    const what = cut(a.element);
    return `${toName === name ? `在${name}里` : `从${name}往${toName}，`}${what.startsWith('把') ? what : `拖「${what}」`}`;
  }
  const label = () => {
    const line = snapshot?.split('\n').find((l) => l.includes(`[ref=${String(a.ref)}]`));
    return line?.match(/^\s*- \S+ "(.+?)"/)?.[1] ?? '没写名字的按钮';
  };
  const hold = ((a.hold as string[] | undefined) ?? []).map((k) => KEYS[k] ?? k).join('');
  const press = `${hold && `按住 ${hold} `}${a.button === 'right' ? '右键点' : a.count === 2 ? '双击' : a.count === 3 ? '连点三下' : '点'}`;
  const step = tool === 'click' ? `${press}「${cut(a.element)}」` : tool === 'click_element' ? `${press}「${label()}」`
    : tool === 'pick_menu' ? `选菜单「${cut((a.path as string[]).join(' › '))}」`
    : tool === 'type_into' ? `在「${label()}」填「${cut(a.text)}」${a.submit === true ? '并回车' : ''}` : tool === 'type_text' ? `输入「${cut(a.text)}」`
    : tool === 'key' ? `按 ${keysOf(String(a.combo))}` : tool === 'open_url' ? `打开 ${cut(a.url)}` : tool === 'scroll' ? '滚动' : '看界面';
  return `在${name}里${step}`;
}

/** sites：浏览器那页按网站定的档，主人自己的浏览器一样算。seen 记下每个应用上次停在哪扇窗、哪个网站、截图是几倍的，下一次照它判。 */
export function computerGuard(look: Look, apps: AppList, sites: () => BrowserSites = () => ({ default: 'allow', rules: [] })): { guard: Guard; seen: NonNullable<Builtin['seen']> } {
  type View = { window: number; host?: string; scale?: number; menu?: true };
  const views = new Map<string, View>();
  // 最近看过的界面和截图，每扇窗各留最新一份：拖的两端可能在两个应用、同一个应用的两扇窗里，hub 只留最新一份。规矩和 server.ts 的 remember 一样。
  let looks: { app: string; window: number; tree?: string; shot?: string; scale: number }[] = [];
  // 这次调用进的是哪几处（跨应用拖有两处）。
  let entered: string[] = [];
  // 名字要现起助手问，记下来。
  const names = new Map<string, string>();
  const nameOf = (app: string) => names.get(app) ?? names.set(app, look.name(app)).get(app) as string;
  /** 主人给这个应用、它正开着的网站定的档。 */
  const place = (app: string, host: string | undefined, say: () => string): { key: string; say: () => string; block?: string; ask?: string; always?: Always } => {
    const site = host ? siteOf(host, sites()) : undefined;
    if (site?.mode === 'ask') return { key: `${app} ${site.key}`, say: () => `${say()}（${host}，你设了先问）`, ask: `要在 ${nameOf(app)} 里看 ${host}，你设了先问` };
    return { key: app, say, ...(site?.mode === 'block' && { block: `主人不许去 ${host}` }),
      ...(apps.list().some((x) => x.bundle === app) && { ask: `要操作 ${nameOf(app)}，你设了先问`, always: { label: `始终允许${nameOf(app)}`, save: () => apps.allow(app) } }) };
  };
  const PANEL = '开着系统的文件选择框，点不了。用 hand_over_files 把文件交给主人';
  /** 拖的一端：给元素的看界面里那一行，给坐标的现问那个点上是什么。 */
  const endOf = (app: string, e: { ref?: string; shot?: string; x?: number; y?: number }) => {
    if (e.ref !== undefined) {
      const line = looks.filter((l) => l.app === app).flatMap((l) => l.tree?.split('\n') ?? []).find((l) => l.includes(`[ref=${e.ref}]`))?.trim();
      return line ? { label: line, target: null, fingerprint: null } : { block: '这份引用过期了，先 ui_tree' };
    }
    const shot = looks.find((l) => l.app === app && l.shot === e.shot);
    if (e.shot === undefined || !shot) return { block: '截图过期，先 screenshot' };
    const probe = readProbe(look.probe(app, String(shot.window), (e.x as number) / shot.scale, (e.y as number) / shot.scale));
    return !probe ? { block: '无法确认目标窗口，停止操作' } : 'panel' in probe ? { block: PANEL } : probe;
  };
  const guard: Guard = (tool, args, _page, snapshot) => {
    const a = (args ?? {}) as { app?: unknown; to_app?: unknown; from?: object; to?: object; path?: string[]; element?: unknown; url?: unknown; x?: unknown; y?: unknown; combo?: unknown; ref?: unknown; submit?: unknown; effect?: Effect };
    // 只核实文件、告诉主人怎么选，不碰那个应用。
    if (tool === 'hand_over_files' || typeof a.app !== 'string') return null;
    const app = a.app, toApp = tool === 'drag' && typeof a.to_app === 'string' ? a.to_app : app;
    const view = views.get(app);
    const say = () => sayOf(tool, nameOf(app), a, snapshot, nameOf(toApp));
    const { block, ...at } = place(app, tool === 'open_url' ? hostOf(String(a.url)) : ['open_app', 'list_browsers', 'list_windows'].includes(tool) ? undefined : view?.host, say);
    if (block && !['ui_tree', 'screenshot', 'zoom'].includes(tool)) return { key: app, block };
    const there = toApp === app ? undefined : place(toApp, views.get(toApp)?.host, say);
    if (there?.block) return { key: toApp, block: there.block };
    entered = [at.key, ...(there ? [there.key] : [])];
    // 没说的退回去让它补，不拿这个去问主人。
    const field = tool === 'type_into' && a.submit === true ? snapshot?.split('\n').find((l) => l.includes(`[ref=${String(a.ref)}]`))?.trim() ?? '' : undefined;
    if (field === '') return { key: app, block: '这份引用过期了，先 ui_tree' };
    const submit = field !== undefined && !field.startsWith('- searchbox ');
    if (!a.effect && (submit || ['click', 'click_element', 'key', 'drag', 'pick_menu'].includes(tool))) return { key: app, block: '没写 effect，补上再调', again: true };
    const declared = DECLARED[a.effect ?? 'none'];
    /** 元也看不出会怎样：可能就是付款，给主人看截图问一句，他事先说过也问。 */
    const judged = <T extends object>(on: T, floor: GateCategory | undefined) =>
      a.effect === 'unsure' ? { ...on, floor: floor ?? 'external_send' as const, forced: true as const } : { ...on, ...(floor && { floor }) };
    const floorOf = (action: { label: string; combo?: string; upload?: boolean }) => (declared === 'spend' ? declared : actionFloor({ ...action, effect: a.effect }) ?? declared);
    if (['click', 'key', 'type_text', 'drag'].includes(tool)) for (const x of new Set([app, toApp])) {
      const v = views.get(x);
      if (v?.menu) { look.closeMenu(x); delete v.menu; }
    }
    if (tool === 'drag') {
      const from = endOf(app, a.from ?? {}), to = endOf(toApp, a.to ?? {});
      if ('block' in from) return { key: app, block: from.block };
      if ('block' in to) return { key: app, block: to.block };
      // 从别处拖进网页就是上传，元说不会发出去也要问；在同一个网页里挪东西不算。
      return judged({ ...at, ...(there && { also: there }), target: JSON.stringify([from.target, to.target]), fingerprint: JSON.stringify([from.fingerprint, to.fingerprint]) },
        floorOf({ label: `${to.label} ${String(a.element)}`, upload: toApp !== app && views.get(toApp)?.host !== undefined }));
    }
    if (tool === 'pick_menu') return judged(at, floorOf({ label: a.path?.at(-1) ?? '' }));
    if (tool === 'click' || tool === 'key' || tool === 'type_text') {
      const window = String(view?.window ?? '');
      const scale = view?.scale ?? 1;
      const probe = readProbe(tool === 'click' && typeof a.x === 'number' && typeof a.y === 'number'
        ? look.probe(app, window, a.x / scale, a.y / scale) : look.probe(app, window));
      if (!probe) return { key: app, block: '无法确认目标窗口或焦点，停止操作' };
      if ('panel' in probe) return { key: app, block: PANEL };
      return judged({ ...at, target: probe.target, fingerprint: probe.fingerprint }, floorOf({ label: probe.label, ...(tool === 'key' && { combo: String(a.combo) }) }));
    }
    return judged(at, declared);
  };
  // 点了链接、主人自己换了页，都会落到别的网站：内容给模型之前再判一次。
  const seen: NonNullable<Builtin['seen']> = (args, meta, text) => {
    // 拖完带回的是终点那边的界面。
    const { app: from, to_app } = args as { app?: unknown; to_app?: unknown }, app = String(to_app ?? from);
    const host = meta.page ? hostOf(meta.page) : undefined;
    // 动过手，别处看到的都不算数了；网址还要留着判下一步。
    if (meta.acted) { looks = []; for (const v of views.values()) delete v.menu; }
    const id = meta.scale !== undefined ? /"shot":"([^"]+)"/.exec(text.split('\n')[0] as string)?.[1] : undefined;
    views.set(app, { window: meta.window, ...(host && { host }), scale: meta.scale ?? views.get(app)?.scale, ...(meta.menu && { menu: true }) });
    looks = [...looks.filter((l) => l.app !== app || l.window !== meta.window || (l.shot === undefined) !== (id === undefined)), { app, window: meta.window, ...(id ? { shot: id } : { tree: text }), scale: meta.scale ?? 1 }].slice(-4);
    const site = host ? siteOf(host, sites()) : undefined;
    if (site?.mode === 'block') return `主人不许去 ${host}`;
    return site?.mode === 'ask' && !entered.includes(`${app} ${site.key}`) ? `${host} 主人设了先问，内容没给你；再调一次会先问他` : undefined;
  };
  return { guard, seen };
}

/** helper 不给就是真的：起之前现编到数据目录。 */
export function computerBuiltin(dataDir: string, apps: AppList, sites?: () => BrowserSites, helper?: Helper): Builtin {
  const run = helper ?? helperOf(dataDir);
  return {
    name: 'computer', label: '电脑操控', solo: true, command: process.execPath,
    args: [SERVER, join(dataDir, 'run', 'computer'), ...run],
    ...computerGuard(lookWith(run), apps, sites), off: true, card: 'app',
    ...(!helper && { prepare: () => buildHelper(dataDir) }),
  };
}
