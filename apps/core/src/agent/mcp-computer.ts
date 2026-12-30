// core 自带的「电脑操控」：读应用的界面元素、截窗口、点、贴字、按键，也管主人点了名的他自己的浏览器。都在后台做，不动主人的鼠标；要系统权限，所以默认关。
// 应用直接用，主人放进「先问我」的进去时问一次。中间只为往外发和花钱停：点之前看底下写着什么，像「发送」「付款」就出卡；
// 读不出字的、按回车的听元照界面说（effect），它也拿不准才问。
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserSites, ComputerApp } from '@yuan/shared';
import { buildHelper, helperOf, type Helper } from '../computer/helper.ts';
import { hostOf, siteOf } from './mcp-browser.ts';
import { actionFloor, DECLARED, type Effect } from './mcp-gate.ts';
import type { Builtin, Guard } from './mcp.ts';

const SERVER = fileURLToPath(new URL('../computer/server.ts', import.meta.url));

/** 闸门要现问的两样：应用名（卡上给主人看），坐标底下那个元素的字（角色加标题、描述、值；查不到是空）。 */
export type Look = { name(bundle: string): string; probe(bundle: string, window: string, x?: number, y?: number): string };

// 闸门是同步的，只能同步跑助手；两样都在一两百毫秒内。
export function lookWith(helper: Helper): Look {
  const [command, ...prefix] = helper as [string, ...string[]];
  const run = (args: string[]) => spawnSync(command, [...prefix, ...args], { encoding: 'utf8', timeout: 5_000 }).stdout?.trim() ?? '';
  return { name: (bundle) => run(['name', bundle]) || bundle, probe: (bundle, window, x, y) => run(['probe', bundle, window, ...(x === undefined ? [] : [String(x), String(y)])]) };
}

export const computerTools = new Set(['open_app', 'list_apps', 'list_browsers', 'open_url', 'ui_tree', 'screenshot', 'click_element', 'type_into', 'click', 'key', 'type_text', 'scroll', 'hand_over_files']);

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
function sayOf(tool: string, name: string, a: Record<string, unknown>, snapshot: string | undefined): string {
  if (tool === 'open_app') return `打开${name}`;
  const label = () => {
    const line = snapshot?.split('\n').find((l) => l.includes(`[ref=${String(a.ref)}]`));
    return line?.match(/^\s*- \S+ "(.+?)"/)?.[1] ?? '没写名字的按钮';
  };
  const step = tool === 'click' ? `点「${cut(a.element)}」` : tool === 'click_element' ? `点「${label()}」`
    : tool === 'type_into' ? `在「${label()}」填「${cut(a.text)}」${a.submit === true ? '并回车' : ''}` : tool === 'type_text' ? `输入「${cut(a.text)}」`
    : tool === 'key' ? `按 ${keysOf(String(a.combo))}` : tool === 'open_url' ? `打开 ${cut(a.url)}` : tool === 'scroll' ? '滚动' : '看界面';
  return `在${name}里${step}`;
}

/** sites：浏览器那页按网站定的档，主人自己的浏览器一样算。seen 记下每个应用上次停在哪扇窗、哪个网站，下一次照它判。 */
export function computerGuard(look: Look, apps: AppList, sites: () => BrowserSites = () => ({ default: 'allow', rules: [] })): { guard: Guard; seen: NonNullable<Builtin['seen']> } {
  const views = new Map<string, { window: number; host?: string }>();
  let entered = '';
  // 名字要现起助手问，记下来。
  const names = new Map<string, string>();
  const nameOf = (app: string) => names.get(app) ?? names.set(app, look.name(app)).get(app) as string;
  const guard: Guard = (tool, args, _page, snapshot) => {
    const a = (args ?? {}) as { app?: unknown; url?: unknown; x?: unknown; y?: unknown; combo?: unknown; ref?: unknown; submit?: unknown; effect?: Effect };
    // 只核实文件、告诉主人怎么选，不碰那个应用。
    if (tool === 'hand_over_files' || typeof a.app !== 'string') return null;
    const app = a.app;
    const view = views.get(app);
    const host = tool === 'open_url' ? hostOf(String(a.url)) : ['open_app', 'list_browsers'].includes(tool) ? undefined : view?.host;
    const site = host ? siteOf(host, sites()) : undefined;
    if (site?.mode === 'block' && !['ui_tree', 'screenshot'].includes(tool)) return { key: app, block: `主人不许去 ${host}` };
    const say = () => sayOf(tool, nameOf(app), a, snapshot);
    const at = site?.mode === 'ask' ? { key: `${app} ${site.key}`, say: () => `${say()}（${host}，你设了先问）`, ask: `要在 ${nameOf(app)} 里看 ${host}，你设了先问` }
      : !apps.list().some((x) => x.bundle === app) ? { key: app, say }
      : { key: app, say, ask: `要操作 ${nameOf(app)}，你设了先问`, always: { label: `始终允许${nameOf(app)}`, save: () => apps.allow(app) } };
    entered = at.key;
    // 没说的退回去让它补，不拿这个去问主人。
    const field = tool === 'type_into' && a.submit === true ? snapshot?.split('\n').find((l) => l.includes(`[ref=${String(a.ref)}]`))?.trim() ?? '' : undefined;
    if (field === '') return { key: app, block: '这份引用过期了，先 ui_tree' };
    const submit = field !== undefined && !field.startsWith('- searchbox ');
    if (!a.effect && (submit || ['click', 'click_element', 'key'].includes(tool))) return { key: app, block: '没写 effect，补上再调', again: true };
    const declared = DECLARED[a.effect ?? 'none'];
    if (tool === 'click' || tool === 'key' || tool === 'type_text') {
      const window = String(view?.window ?? '');
      const probe = readProbe(tool === 'click' && typeof a.x === 'number' && typeof a.y === 'number'
        ? look.probe(app, window, a.x, a.y) : look.probe(app, window));
      if (!probe) return { key: app, block: '无法确认目标窗口或焦点，停止操作' };
      if ('panel' in probe) return { key: app, block: '开着系统的文件选择框，点不了。用 hand_over_files 把文件交给主人' };
      const floor = declared === 'spend' ? declared : actionFloor({ label: probe.label, combo: tool === 'key' ? String(a.combo) : undefined, effect: a.effect }) ?? declared;
      const bound = { ...at, target: probe.target, fingerprint: probe.fingerprint };
      // 元也看不出会怎样：可能就是付款，给主人看截图问一句，他事先说过也问。
      if (a.effect === 'unsure') return { ...bound, floor: floor ?? 'external_send', forced: true };
      return { ...bound, ...(floor && { floor }) };
    }
    if (a.effect === 'unsure') return { ...at, floor: 'external_send', forced: true };
    return declared ? { ...at, floor: declared } : at;
  };
  // 点了链接、主人自己换了页，都会落到别的网站：内容给模型之前再判一次。
  const seen: NonNullable<Builtin['seen']> = (args, meta) => {
    const app = String((args as { app?: unknown }).app);
    const host = meta.page ? hostOf(meta.page) : undefined;
    views.set(app, { window: meta.window, ...(host && { host }) });
    const site = host ? siteOf(host, sites()) : undefined;
    if (site?.mode === 'block') return `主人不许去 ${host}`;
    return site?.mode === 'ask' && entered !== `${app} ${site.key}` ? `${host} 主人设了先问，内容没给你；再调一次会先问他` : undefined;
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
