// core 自带的「电脑操控」：一个很薄的 stdio MCP 服务，每个动作转给 Swift 助手（main.swift 那几个文件）。
// 两条路：读得到无障碍树的应用按元素操作；读不到的（微信这类）走截图加坐标。都在后台做，不动主人的鼠标、不换最前的应用。
// 主人自己的浏览器也是一个应用，照样按元素操作：点了名就在那个浏览器里做，用他自己的登录。
// 用法：node server.ts <截图目录> <助手命令…>（助手命令在测试里可以是 node 跑一个假脚本）。
import { randomInt, randomUUID } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ROUTE } from '../agent/device-notes.ts';
import { EFFECT_ABOUT, EFFECTS } from '../agent/mcp-gate.ts';
import { sizeText } from '../channels/approval-text.ts';
import { uploadFiles } from '../workers/access.ts';

const [shots, command, ...prefix] = process.argv.slice(2);
if (!shots || !command) throw new Error('用法：server.ts <截图目录> <助手命令…>');
mkdirSync(shots, { recursive: true });
// 截图目录固定是 <数据目录>/run/computer。
const dataDir = resolve(shots, '../..');

// _meta 给 core 看：这次停在哪扇窗、哪个网址，截图的像素是窗口点的几倍（scale），闸门照它判。acted：动过手了，之前看的都不算数；menu：右键菜单开着。
type Reply = { content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]; isError?: boolean; _meta?: { window: number; page: string; scale?: number; acted?: true; menu?: true } };
// 只看不动的：手上的引用和截图照样能用，开着的右键菜单也不用关。
const PEEK = new Set(['apps', 'browsers', 'windows', 'zoom', 'context', 'menu']);
// 助手失败时那句话（没权限、没窗口、没装）原样回给模型，让它照实说，不卡住。
function run(args: string[], done: (out: string) => Reply = (out) => ({ content: [{ type: 'text', text: out }] })): Reply {
  const verb = args[0] as string;
  if (!PEEK.has(verb)) invalidate();
  // 右键菜单开着时那个应用什么都不响应，还盖在主人的窗口上：动别的就先关掉。读菜单栏系统会顺手关掉它，也算。
  if (verb === 'menu' || (!PEEK.has(verb) && verb !== 'context-pick')) { closeMenu(); menu = undefined; }
  const r = spawnSync(command as string, [...prefix, ...args], { encoding: 'utf8', timeout: 30_000 });
  if (r.status !== 0) return failure(r.status === null ? 'unknown' : 'rejected', r.stderr?.trim() || '助手没有回应');
  try {
    const out = r.stdout.trim();
    if (out.startsWith('{') && JSON.parse(out).status === 'file_panel') return panelOpen(args[1] as string);
    return done(out);
  }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return failure('unknown', '助手回复无法确认，禁止重放');
  }
}

type Node = { d: number; ref: string; role: string; name: string; value: string; act: boolean; at?: number[] };
const text = (t: string, isError?: true): Reply => ({ content: [{ type: 'text', text: t }], ...(isError && { isError }) });
const LINES = 400;
// 引用是「快照号.第几行」，只认最新一份树里的：地板闸门也只查最新一份快照，两边才对得上。真路径留在这里，助手不留状态，每次照路径现走。
// 起点随机：这个服务重启以后，模型手里的旧引用不会碰巧对上。
let snap = randomInt(36 ** 4, 36 ** 5);
// lines 是整扇窗的内容，留着和动作之后的比；只读了一块、或太大没走完的没有。
type Tree = { app: string; target: string; refs: Map<string, Node>; lines?: string[] };
let latest: Tree | undefined;
type Shot = { app: string; target: string; id: string; origin: number[]; scale: number; data: Buffer };
let shot: Shot | undefined;
// 最近看过的界面和截图，每扇窗各留最新一份：拖的两端可能在两个应用、也可能在同一个应用的两扇窗里，都要认；别的动作只认最新那一份（latest、shot）。
let looks: (Tree | Shot)[] = [];
const windowIn = (target: string) => target.split(':')[2];
function remember(look: Tree | Shot) {
  looks = [...looks.filter((l) => 'refs' in l !== 'refs' in look || l.app !== look.app || windowIn(l.target) !== windowIn(look.target)), look].slice(-4);
}
let uncertain = false;
// 上一次看界面用的哪条路：滚动完照这条路带回新界面。
let seen: 'tree' | 'shot' = 'shot';
// 点了名的窗口（open_url 新开的、观察时带了 window 的）：之后一直认它，主人把自己的窗口点到前面也不会跟着跑。
const chosen = new Map<string, number>();
const windowOf = (app: string) => String(chosen.get(app) ?? '');
// open_url 开的那扇是元自己的，再开网址就在它里面换，不往主人屏幕上堆窗口。十分钟没用过的可能是留给他看的，不再动它。
const own = new Map<string, { window: number; at: number }>();
const OWN_MS = 10 * 60_000;
const ownOf = (app: string) => { const w = own.get(app); return w && Date.now() - w.at < OWN_MS ? String(w.window) : ''; };
const used = (app: string, window: number) => { const w = own.get(app); if (w?.window === window) w.at = Date.now(); };

// 元自己的光标，画给主人看它在哪儿点；是另一扇透明小窗，和主人的鼠标无关。画不出来不耽误动作，最多等它一秒。
let cursor: ChildProcess | undefined;
const pen = () => cursor ??= spawn(command as string, [...prefix, 'cursor'], { stdio: ['pipe', 'pipe', 'ignore'] }).on('close', () => { cursor = undefined; });
async function point(at: number[] | undefined, target: string, press = true): Promise<void> {
  const [x, y] = at ?? [];
  if (x === undefined || y === undefined) return;
  const c = pen();
  await new Promise<void>((done) => {
    const late = setTimeout(done, 1000);
    c.stdout?.once('data', () => { clearTimeout(late); done(); });
    c.stdin?.write(`${JSON.stringify({ x, y, window: Number(target.split(':')[2]), press })}\n`);
  });
}

// 看一眼也报一声：光标到这扇窗里待着，主人看得出元在用哪扇。为读浏览器打开的无障碍开关也靠它：歇下来由光标那个进程关掉。
const watch = (window: number) => { pen().stdin?.write(`${JSON.stringify({ window })}\n`); };

// 右键点开的菜单。open 是还开着；again 照原样再点开一次：等主人点头可能要几分钟，菜单不能一直盖在他屏幕上。
const MENU_MS = 20_000;
let menu: { app: string; open: boolean; timer: NodeJS.Timeout; again: () => Reply } | undefined;
function closeMenu() {
  if (!menu?.open) return;
  menu.open = false; clearTimeout(menu.timer);
  spawnSync(command as string, [...prefix, 'context-close', menu.app], { timeout: 5_000 });
}
function menuOpened(app: string, again: () => Reply) {
  if (menu) clearTimeout(menu.timer);
  menu = { app, open: true, timer: setTimeout(closeMenu, MENU_MS), again };
}

function invalidate() { latest = undefined; shot = undefined; }
function failure(status: 'blocked' | 'unknown' | 'rejected', reason: string) {
  invalidate();
  if (status === 'unknown') uncertain = true;
  return text(JSON.stringify({ status, reason, retry: false }), true);
}
// 系统的文件选择框是另一扇窗，点它、按键都会落错地方：停下，让主人自己选。不算出错，免得它换个法子接着点。
const panels = new Set<string>();
function panelOpen(app: string): Reply {
  panels.add(app); uncertain = false;
  return text(JSON.stringify({ status: 'needs_owner', reason: 'file_panel', app, files: [],
    next: '系统的文件选择框开着，别再点、别按键。用 hand_over_files 带上文件的绝对路径，交给主人选；要不要传、传哪个还不确定，就先问主人', retry: false }));
}
const stale = () => failure('blocked', '这份引用过期了，先 ui_tree');
const staleShot = () => failure('blocked', '截图过期，先 screenshot');

// target 是「进程号:启动时间:窗口号:宽x高」。两次之间变的是什么，没变是 undefined。
function drift(was: string, now: string): string | undefined {
  const [pid, start, id, size] = was.split(':'), [pid2, start2, id2, size2] = now.split(':');
  if (pid !== pid2 || start !== start2) return '应用重开过';
  if (id !== id2) return '换了一扇窗口';
  return size === size2 ? undefined : `窗口大小从 ${size} 变成 ${size2}`;
}
const MENU = '右键菜单开着，用 pick_menu 选，path 从 menu 里的 title 写起；要做别的它会先关掉';
const SAME = '界面没有变化，这一下很可能没生效，换个办法，别照样再来';
/** 动作的结果里添上界面变没变。只有「收下了」才用得着这句：回读证实过的不靠界面判断。 */
const accepted = (head: object) => (head as { status?: string }).status === 'accepted';
// 拖成了但终点没露出来也是「没变」：照样再拖就投了两份，先去核实。
const SAME_DRAG = '终点这边看不出变化，不一定没成：先看清两边（滚一滚、换个视图），别直接再拖';
// 终点窗口变了不等于放下了：没人收也会先高亮一下。
const DROPPED = '在后台放下了，收没收到以两边现在的界面为准；确实没放下才带 mouse 再拖一次';
const verdict = (head: object, changed: boolean, more: object) =>
  changed ? { ...head, changed, ...more, ...('how' in head && head.how === 'background' && { note: DROPPED }) } : accepted(head) ? { ...head, changed, note: 'how' in head ? SAME_DRAG : SAME } : head;
/** 前后两份树差在哪：最多六行，+ 是多了的，- 是少了的。 */
function changes(before: string[], after: string[]): string[] {
  const minus = (a: string[], b: string[]) => {
    const left = new Map<string, number>();
    for (const l of b) left.set(l, (left.get(l) ?? 0) + 1);
    return a.filter((l) => { const n = left.get(l) ?? 0; left.set(l, n - 1); return n <= 0; });
  };
  const short = (sign: string) => (l: string) => `${sign} ${l.trim().slice(2, 80)}`;
  const more = minus(after, before).map(short('+')), less = minus(before, after).map(short('-'));
  const some = more.slice(0, Math.max(3, 6 - less.length));
  return [...some, ...less.slice(0, 6 - some.length)];
}

const row = (n: Node, ref = '') => `${'  '.repeat(n.d)}- ${n.role}${n.name ? ` ${JSON.stringify(n.name)}` : ''}${ref}${n.value ? `: ${n.value.replace(/[\r\n]/g, ' ')}` : ''}`;
function tree(app: string, under?: Node, expected = '', head?: object, before?: Tree, again = false): Reply {
  return run(['tree', app, under?.ref ?? '', expected, windowOf(app)], (out) => {
    const { nodes, cut, target, window, page } = JSON.parse(out) as { nodes: Node[]; cut: boolean; target: string; window: number; page: string };
    // 窗口在别的桌面或被收起时系统一个窗口都不给，截图也一样看不到，得先切过来。
    if (!under && nodes.length === 0) return failure('blocked', '这个应用现在没有窗口在当前桌面上，先 open_app 把它打开再 ui_tree；还是没有就是在别的桌面，问主人要不要切过去（open_app 带 front）');
    if (!nodes.some((n) => n.act)) return failure('blocked', '读不到这个应用的界面元素，改用 screenshot 看图、click 按坐标点');
    if (!target) return failure('blocked', '无法确认窗口');
    // 慢的应用要过一会儿才有动静：说没变之前再看一次。
    if (!again && head && accepted(head) && before?.lines && !cut && !drift(before.target, target) && before.lines.join('\n') === nodes.map((n) => row(n)).join('\n')) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);
      return tree(app, under, expected, head, before, true);
    }
    uncertain = false; panels.delete(app); seen = 'tree'; used(app, window);
    snap += 1;
    const shown = nodes.slice(0, LINES);
    const refOf = (i: number) => `${snap.toString(36)}.${i + 1}`;
    latest = { app, target, refs: new Map(shown.map((n, i) => [refOf(i), n])), ...(!under && !cut && { lines: nodes.map((n) => row(n)) }) };
    remember(latest);
    const lines = shown.map((n, i) => row(n, ` [ref=${refOf(i)}]`));
    if (nodes.length > LINES) lines.push(`（还有 ${nodes.length - LINES} 行没列出；ui_tree 带 ref 只读那一块）`);
    else if (cut) lines.push('（元素太多，只走了一部分；ui_tree 带 ref 只读那一块）');
    if (page) lines.unshift(`- Page URL: ${page}`);
    watch(window);
    if (head) {
      const moved = before && drift(before.target, target);
      const now = latest.lines;
      const known = before && (moved || (before.lines && now));
      const diff = before?.lines && now ? changes(before.lines, now) : [];
      const same = !moved && before?.lines?.join('\n') === now?.join('\n');
      lines.unshift(JSON.stringify(known ? verdict(head, !same, { diff: [...(moved ? [moved] : []), ...diff].slice(0, 6) }) : head));
    }
    return { ...text(lines.join('\n')), _meta: { window, page, ...(head && { acted: true }) } };
  });
}
/** 上一张图写成临时文件给助手比，用完就删。没有就给空的，助手不比。 */
function withFile(before: Shot | undefined, use: (file: string) => Reply): Reply {
  if (!before) return use('');
  const file = join(shots as string, `before-${randomUUID()}.png`);
  writeFileSync(file, before.data);
  try { return use(file); } finally { unlinkSync(file); }
}
type Word = { text: string; x: number; y: number };
const WORDS = 120;
function wordsText(words: Word[], error?: string): string {
  if (error) return `\n（没认出图上的字：${error}）`;
  if (!words.length) return '';
  const lines = words.slice(0, WORDS).map((w) => `「${w.text}」 ${w.x},${w.y}`);
  if (words.length > WORDS) lines.push(`（还有 ${words.length - WORDS} 行没列出）`);
  return `\n图上认出来的字和它的中心点，可能认错；要点它，click 就用这个坐标：\n${lines.join('\n')}`;
}
function shoot(app: string, head?: object, before?: Shot): Reply {
  const id = randomUUID();
  const file = join(shots as string, 'shot-' + id + '.png');
  return withFile(before, (old) => run(['shot', app, file, windowOf(app), old], (out) => {
    const { size, scale, target, origin, window, page, words = [], wordsError, changed, share } = JSON.parse(out) as
      { size: string; scale: number; target: string; origin: number[]; window: number; page: string; words?: Word[]; wordsError?: string; changed?: boolean; share?: number };
    if (!target) return failure('blocked', '无法确认截图窗口');
    const data = readFileSync(file);
    unlinkSync(file);
    shot = { app, id, target, origin, scale, data };
    remember(shot);
    uncertain = false; panels.delete(app); seen = 'shot'; used(app, window); watch(window);
    const moved = before && drift(before.target, target);
    const told = moved ? verdict(head ?? {}, true, { diff: [moved] })
      : changed === undefined ? head : verdict(head ?? {}, changed, { area: (share ?? 0) < 0.01 ? '不到 1%' : `约 ${Math.round((share ?? 0) * 100)}%` });
    return { content: [{ type: 'text', text: JSON.stringify({ ...told, shot: id, size, target, ...(page && { page }) }) + wordsText(words, wordsError) },
      { type: 'image', data: data.toString('base64'), mimeType: 'image/png' }], _meta: { window, page, scale, ...(head && { acted: true }) } };
  }));
}
// 做完带回新界面，省得模型每一步都再读一次。系统收下不等于办成了，这句话要跟着界面一起给。
// 说不准的（unknown、partial）不带界面、直接停：没有证据就不能把整个动作再发一遍。
const LOOK = '系统收下了，有没有生效看现在的界面；没生效先弄清原因，别照样再来一遍';
function action(args: string[], after?: (head: object) => Reply): Reply {
  looks = [];
  return run(args, (out) => {
    const result = out.startsWith('{') ? JSON.parse(out) : { status: 'unknown', delivery: out };
    if (!['verified', 'accepted', 'unknown', 'partial', 'blocked', 'rejected'].includes(result.status)) return failure('unknown', '无法确认操作结果');
    const head = { ...result, retry: false, ...(result.status === 'accepted' && { note: LOOK }), ...(result.menu && { note: MENU, menu: (result.menu as Item[]).map(slim) }) };
    if (result.status !== 'verified' && result.status !== 'accepted') {
      uncertain = result.status === 'unknown' || result.status === 'partial';
      return text(JSON.stringify(head), true);
    }
    const next = after?.(head);
    if (!next?.isError) return next ?? text(JSON.stringify(head));
    // 收下了却看不到结果：和说不准一样，先重新观察。
    uncertain = result.status === 'accepted';
    return text(JSON.stringify({ ...result, retry: false, ...(uncertain && { status: 'unknown' }), observation: 'failed' }), true);
  });
}
// 菜单项只写特别的：灰的、打了勾的、有下一级的、有快捷键的。
type Item = { title: string; enabled: boolean; checked: boolean; hasSubmenu: boolean; shortcut?: string };
const slim = (i: Item) => ({ title: i.title, ...(!i.enabled && { enabled: false }), ...(i.checked && { checked: true }), ...(i.hasSubmenu && { hasSubmenu: true }), ...(i.shortcut && { shortcut: i.shortcut }) });
type Way = { button?: 'left' | 'right'; count?: number; hold?: string[] };
/** 怎么点，给助手的写法。空的就是左键单击，照旧走「按下」。 */
const wayOf = ({ button = 'left', count = 1, hold = [] }: Way) => (button === 'left' && count === 1 && !hold.length ? '' : JSON.stringify({ button, count, hold }));
/** 点完看界面；点开了右键菜单就记住它，看界面时不和点之前比：菜单不在窗口里，比不出来。 */
const orMenu = (app: string, again: () => Reply, view: (head: object, compare: boolean) => Reply) => (head: object): Reply => {
  const opened = 'menu' in head;
  const r = view(head, !opened);
  if (!opened || r.isError) return r;
  menuOpened(app, again);
  return { ...r, ...(r._meta && { _meta: { ...r._meta, menu: true } }) };
};
const withTree = (app: string, before?: Tree) => (head: object): Reply => tree(app, undefined, '', head, before);

async function act(a: { app: string; ref: string }, verb: string, extra: string[]) {
  const n = latest?.app === a.app ? latest.refs.get(a.ref) : undefined;
  if (!n || !latest) return stale();
  const before = latest, { target } = before;
  await point(n.at, target);
  // 点完可能弹新窗、换大小：没点名窗口的，读现在最前面的那扇，不要求还是原来那扇。
  const args = [verb, a.app, n.ref, n.role, n.name, ...extra, target];
  return action(args, orMenu(a.app, () => action(args), (head, compare) => tree(a.app, undefined, '', head, compare ? before : undefined)));
}

const bound = { target: z.string(), fingerprint: z.string() };
const effect = z.enum(EFFECTS).describe(EFFECT_ABOUT);
function deliver(a: { app: string; target: string; fingerprint: string }, verb: string, extra: string[]) {
  if (uncertain) return failure('blocked', '上一步结果未确认，禁止重放，先重新观察');
  const before = shot?.app === a.app ? shot : undefined;
  const post = (after?: (head: object) => Reply) => verb === 'click'
    // 点之前助手要拿当时那张图核对那一块；贴字、按键不看位置。
    ? withFile(before, (file) => action([verb, a.app, ...extra.slice(0, 2), file, ...extra.slice(2), a.target, a.fingerprint], after))
    : action([verb, a.app, ...extra, a.target, a.fingerprint], after);
  return post(orMenu(a.app, () => post(), (head, compare) => shoot(a.app, head, compare ? before : undefined)));
}

const app = z.string().min(1).describe('应用的 bundle id，如 com.apple.calculator；不知道就先 list_apps');
const server = new McpServer({ name: 'computer', version: '1' });
server.registerTool('list_apps', { description: '本机装了哪些应用、哪些正在跑：每行 名字、bundle id', annotations: { readOnlyHint: true } }, () =>
  run(['apps'], (out) => ({ content: [{ type: 'text', text: (JSON.parse(out) as { name: string; bundle: string; running: boolean }[])
    .map((a) => `${a.name}\t${a.bundle}${a.running ? '\t在跑' : ''}`).join('\n') }] })));
server.registerTool('open_app', { description: '打开这个应用。默认在后台开，主人眼前的窗口不换；主人明说要切过去、要看着它时才带 front', inputSchema: { app, front: z.boolean().optional() } }, (a) => { chosen.delete(a.app); return action([a.front ? 'front' : 'open', a.app]); });
server.registerTool('list_browsers', { description: '主人自己的浏览器有哪些：名字、bundle id、哪个最近在用（recent）、哪个是默认。带 app 再列这个浏览器开着的窗口（window）、正显示的网址和标签页。'
  + '主人点名了浏览器（「我的 Chrome」「Safari 里」「ego」）或者指着他开着的页面（「我现在这个网页」就是 recent 那个）时用它找准是哪个、哪扇窗，再用 ui_tree 带 app 和 window 操作，用的是主人自己的登录；没点名的上网用 browser_ 开头那些，用哪台看 browser_navigate 的说明',
  inputSchema: { app: app.optional() }, annotations: { readOnlyHint: true } }, (a) =>
  run(['browsers', ...(a.app ? [a.app] : [])], (out) => (a.app && out === '[]' ? failure('rejected', '它不是浏览器，或者没装') : text((JSON.parse(out) as object[]).map((b) => JSON.stringify(b)).join('\n')))));
server.registerTool('open_url', { description: '在主人点名的浏览器里打开一个网址：在后台用你自己的一扇窗，再开别的网址也是在这扇里换，不动他正在看的窗口和标签页，做完带回页面界面；之后对这个 app 的操作都落在这扇窗里。' + ROUTE, inputSchema: { app, url: z.url({ protocol: /^https?$/ }) } }, (a) => {
  chosen.delete(a.app);
  return action(['open', a.app, a.url, ownOf(a.app)], (head) => {
    const { window } = head as { window: number };
    chosen.set(a.app, window); own.set(a.app, { window, at: Date.now() });
    return withTree(a.app)(head);
  });
});
const ref = z.string().min(1).describe('ui_tree 最新一份里的 ref');
const window = z.number().int().optional().describe('哪扇窗口（list_windows、list_browsers 给的 window）；给过一次就一直认它，不给就是这个应用最前面那扇');
const observe = (a: { app: string; window?: number }) => { if (a.window !== undefined) chosen.set(a.app, a.window); };
server.registerTool('list_windows', { description: '这个应用开着哪些窗口，每行一个：window、标题、大小、在当前桌面看不看得见（onscreen）、是不是收起来了（minimized）、是不是它最前面那扇（front）。要的不是最前面那扇，就拿这里的 window 给 ui_tree、screenshot；onscreen 是 false 的先 open_app', inputSchema: { app }, annotations: { readOnlyHint: true } }, (a) =>
  run(['windows', a.app], (out) => text((JSON.parse(out) as object[]).map((w) => JSON.stringify(w)).join('\n') || '这个应用没有开着的窗口')));
server.registerTool('ui_tree', { description: '读这个应用一扇窗口里能点、能填、带字的界面元素，每行一个带 ref。操作应用先用它：读得到就用 click_element、type_into；读不到再用 screenshot 加 click。都在后台做，不动主人的鼠标', inputSchema: { app, window, ref: ref.optional().describe('只读这个元素底下（树太长被截断时用）') }, annotations: { readOnlyHint: true } }, (a) => {
  if (a.ref === undefined) { observe(a); return tree(a.app); }
  const n = latest?.app === a.app ? latest.refs.get(a.ref) : undefined;
  return n ? tree(a.app, n, latest?.target) : stale();
});
const way = {
  button: z.enum(['left', 'right']).optional().describe('默认 left。right 点开右键菜单，菜单项在返回第一行的 menu 里，接着用 pick_menu 选'),
  count: z.number().int().min(1).max(3).optional().describe('连点几下，默认 1：2 是双击（打开、选一个词），3 是选整行'),
  hold: z.array(z.enum(['cmd', 'shift', 'option', 'ctrl'])).optional().describe('点的时候按住的键：cmd 多选，shift 连选') };
server.registerTool('click_element', { description: '点 ui_tree 里的一个元素（按钮、链接、菜单项、输入区…），也能右键、双击、按住 cmd 多选；做完带回新界面', inputSchema: { app, ref, ...way, effect } }, (a) =>
  act(a, 'press', [wayOf(a)]));
server.registerTool('type_into', { description: '把 ui_tree 里一个输入框的内容换成这段文字；滑块、步进器也用它，text 填数值。submit 为 true 再回车提交，这时要带 effect；做完带回新界面', inputSchema: { app, ref, text: z.string(), submit: z.boolean().optional(), effect: effect.optional() } }, (a) =>
  act(a, 'set', [a.text, a.submit ? '1' : '0']));
server.registerTool('screenshot', { description: '截这个应用一扇窗口的图，被别的窗口挡住也截得到。click 的坐标就是这张图上的像素坐标，左上角是 (0,0)；图上认得出的字连同坐标一起给', inputSchema: { app, window }, annotations: { readOnlyHint: true } }, (a) => { observe(a); return shoot(a.app); });
const shotId = z.string().describe('最近一张截图的 shot 编号');
server.registerTool('zoom', { description: '把最近一张截图里的一块按屏幕原生倍率放大给你看：字太小、图标认不清时用。x、y、width、height 是那张截图上的像素。只是看清楚：之后 click 的坐标仍然用原来那张截图的，不是放大图的；原来的 shot 编号继续有效',
  inputSchema: { app, shot: shotId, x: z.number().min(0), y: z.number().min(0), width: z.number().positive(), height: z.number().positive() }, annotations: { readOnlyHint: true } }, (a) => {
  const from = shot;
  if (from?.app !== a.app || from.id !== a.shot) return staleShot();
  const file = join(shots as string, `zoom-${randomUUID()}.png`);
  return run(['zoom', a.app, file, ...[a.x, a.y, a.width, a.height].map((v) => String(v / from.scale)), from.target], (out) => {
    const { size, window, page } = JSON.parse(out) as { size: string; window: number; page: string };
    const data = readFileSync(file).toString('base64');
    unlinkSync(file);
    return { content: [{ type: 'text', text: JSON.stringify({ zoom: size, shot: from.id, note: '坐标仍然用原来那张截图的' }) }, { type: 'image', data, mimeType: 'image/png' }], _meta: { window, page, scale: from.scale } };
  });
});
server.registerTool('scroll', { description: '在这个应用的窗口里上下左右滚动，做完带回新界面。不给位置就滚窗口正中；分栏的给 ref（ui_tree 里那一栏的元素）或 x、y（最近一张截图上的坐标）', inputSchema: { app, direction: z.enum(['up', 'down', 'left', 'right']), pages: z.number().positive().max(10).default(1).describe('滚几屏'), ref: ref.optional(), x: z.number().optional(), y: z.number().optional() } }, (a) => {
  const n = latest?.app === a.app && a.ref ? latest.refs.get(a.ref) : undefined;
  if (a.ref && !n) return stale();
  const wasTree = latest?.app === a.app ? latest : undefined, wasShot = shot?.app === a.app ? shot : undefined;
  if ((a.x !== undefined || a.y !== undefined) && !wasShot) return staleShot();
  const at = (v?: number) => (v === undefined || !wasShot ? '' : String(v / wasShot.scale));
  const back = seen;
  return action(['scroll', a.app, a.direction, String(a.pages), at(a.x), at(a.y), n?.ref ?? '', (wasTree ?? wasShot)?.target ?? ''],
    back === 'tree' ? withTree(a.app, wasTree) : (head) => shoot(a.app, head, wasShot));
});
server.registerTool('click', { description: '按坐标点（坐标取自最近一张截图），也能右键、双击、按住 cmd 多选；做完带回新截图。ui_tree 读得到时用 click_element', inputSchema: { app, ...bound, shot: shotId, element: z.string().min(1).describe('点的是什么，照截图上看到的写，如「发送按钮」；要问主人时给他看'), ...way, effect, x: z.number(), y: z.number() } }, async (a) => {
  if (shot?.app !== a.app || shot.id !== a.shot) return staleShot();
  const moved = drift(shot.target, a.target);
  if (moved) return failure('blocked', `${moved}，先 screenshot`);
  // 模型给的是图上的像素，助手和光标要的是窗口里的点。
  const x = a.x / shot.scale, y = a.y / shot.scale;
  if (!uncertain) await point([(shot.origin[0] as number) + x, (shot.origin[1] as number) + y], a.target);
  return deliver(a, 'click', [String(x), String(y), wayOf(a)]);
});
const end = z.union([z.object({ ref: z.string().min(1) }), z.object({ shot: z.string(), x: z.number(), y: z.number() })]);
type End = z.infer<typeof end>;
server.registerTool('drag', { description: '从一处按住拖到另一处松开：拖文件、排序、画线、选一段文字，也能拖到另一个应用（给 to_app）。两端各给 {ref}（ui_tree 里的）或 {shot, x, y}（截图上的），读得到元素先用 ref；跨应用先把两边都看一遍，再拖。'
  + '滑块用 type_into，能用菜单、复制粘贴办到的别拖。能在后台拖就不动主人的鼠标；从访达里拖东西、终点被挡着、要按着 hold 时会自己借他的鼠标约一秒',
  inputSchema: { app, to_app: app.optional().describe('终点在另一个应用时给它的 bundle id'), from: end, to: end, via: z.array(z.object({ x: z.number(), y: z.number() })).max(20).optional().describe('中途经过的点，画折线用；坐标和 from 是同一张截图'),
    hold: way.hold, mouse: z.boolean().optional().describe('直接借主人的鼠标拖。只在后台拖过、看过两边确实没放下时才用，不然会拖两次'),
    element: z.string().min(1).describe('拖的是什么、拖到哪，写成「把 X 拖到 Y」；要问主人时给他看'), effect, ...bound } }, async (a) => {
  if (uncertain) return failure('blocked', '上一步结果未确认，禁止重放，先重新观察');
  const toApp = a.to_app ?? a.app;
  // 闸门核对过的窗口和那个点上的元素，起点、终点各一份；给元素的那端没有。
  const targets = JSON.parse(a.target) as (string | null)[], prints = JSON.parse(a.fingerprint) as (string | null)[];
  const find = (app: string, e: End, i: number) => {
    if ('ref' in e) {
      const t = looks.find((l): l is Tree => 'refs' in l && l.app === app && l.refs.has(e.ref)), n = t?.refs.get(e.ref);
      return n && t ? { tree: t, node: n, spec: { bundle: app, target: t.target, path: n.ref, role: n.role, name: n.name } } : stale();
    }
    const s = looks.find((l): l is Shot => 'id' in l && l.app === app && l.id === e.shot);
    if (!s) return staleShot();
    const moved = drift(s.target, targets[i] ?? s.target);
    if (moved) return failure('blocked', `${moved}，先 screenshot`);
    return { shot: s, spec: { bundle: app, target: s.target, x: e.x / s.scale, y: e.y / s.scale, fingerprint: prints[i] ?? '' } };
  };
  const from = find(a.app, a.from, 0), to = find(toApp, a.to, 1);
  if ('content' in from) return from;
  if ('content' in to) return to;
  const scale = from.shot?.scale;
  if (a.via?.length && !scale) return failure('blocked', 'via 是截图上的坐标，from 也要用同一张截图的 {shot, x, y}');
  await point(from.node?.at ?? (from.shot && [(from.shot.origin[0] as number) + (from.spec.x as number), (from.shot.origin[1] as number) + (from.spec.y as number)]), from.spec.target);
  // 终点那边按看它的那条路带回新界面。
  const view = (head: object) => (to.tree ? tree(toApp, undefined, '', head, to.tree) : shoot(toApp, head, to.shot));
  return withFile(from.shot, (one) => withFile(to.shot, (two) => action(['drag', a.app, JSON.stringify({
    from: { ...from.spec, ...(one && { shot: one }) }, to: { ...to.spec, ...(two && { shot: two }) },
    via: a.via?.map((p) => ({ x: p.x / (scale as number), y: p.y / (scale as number) })), hold: a.hold, mouse: a.mouse })], view)));
});
const path = z.array(z.string().min(1));
/** 菜单作用在刚才看的那扇窗上；没看过就是这个应用最前面那扇。 */
const menuArgs = (app: string, path: string[]) => {
  const target = (latest?.app === app ? latest : shot?.app === app ? shot : undefined)?.target ?? '';
  return [app, JSON.stringify(path), target, windowOf(app)];
};
server.registerTool('read_menu', { description: '看这个应用菜单栏里有什么命令：path 是一级级的标题，如 ["文件"]，不给就是顶层；右键菜单开着时看的是右键菜单。每行一项，只写特别的：enabled 是 false 的现在不能用，hasSubmenu 有下一级。不打开菜单，刚才的界面和截图照样能用', inputSchema: { app, path: path.default([]) }, annotations: { readOnlyHint: true } }, (a) => {
  return run([menu?.open && menu.app === a.app ? 'context' : 'menu', ...menuArgs(a.app, a.path)], (out) => {
    const { items, why } = JSON.parse(out) as { items?: (Item | string)[]; why?: string };
    if (why && items?.length !== 0) return text(JSON.stringify({ status: 'blocked', reason: why, ...(items && { items }), retry: false }), true);
    return text((items as Item[]).map((i) => JSON.stringify(slim(i))).join('\n') || (why ?? '这一级是空的'));
  });
});
server.registerTool('pick_menu', { description: '选菜单里的一项：存储、导出、新建这类菜单里有的命令优先用它，不靠快捷键。path 是一级级的标题，如 ["文件", "导出为 PDF…"]；刚用右键点开了菜单就是选那个菜单里的。不知道标题先 read_menu。做完带回新界面', inputSchema: { app, path: path.min(1), effect } }, (a) => {
  if (uncertain) return failure('blocked', '上一步结果未确认，禁止重放，先重新观察');
  const from = menu?.app === a.app ? menu : undefined, args = menuArgs(a.app, a.path);
  const before = latest?.app === a.app ? latest : undefined, was = shot?.app === a.app ? shot : undefined;
  // 右键菜单等久了已经关了：照原样再点开，那个点上的东西变了助手会拒绝。
  if (from && !from.open) {
    const r = from.again();
    if (r.isError) return r;
    menuOpened(a.app, from.again);
  }
  const back = seen;
  return action([from ? 'context-pick' : 'menu-pick', ...args], (head) => {
    if (menu) { clearTimeout(menu.timer); menu = undefined; }
    return back === 'tree' ? tree(a.app, undefined, '', head, before) : shoot(a.app, head, was);
  });
});
server.registerTool('type_text', { description: '往这扇窗口里有光标的地方输入一段文字（贴进去，不经输入法）；要先点过输入区。ui_tree 读得到时用 type_into，它填不进去的（网页里的富文本编辑框）再用这个', inputSchema: { app, ...bound, text: z.string().min(1) } }, (a) =>
  deliver(a, 'type', [a.text]));
server.registerTool('key', { description: '在这扇窗口里按一个键或组合键：字母、数字、键盘上的符号（* + ? 这类直接写，不用加 shift）、return tab space delete escape up down left right home end pageup pagedown；组合键用 + 连，如 cmd+a、cmd+shift+z、cmd++', inputSchema: { app, ...bound, combo: z.string().min(1), effect } }, (a) =>
  deliver(a, 'key', [a.combo]));
server.registerTool('hand_over_files', { description: '要往网页或应用里传文件，而弹出了系统的文件选择框、或网页只收拖拽时用：核实这几个文件能传，再给你一句话转告主人，由他自己选或拖进去。不点任何东西。你自己的浏览器（browser_ 开头的）不用它，用 browser_file_upload',
  inputSchema: { app, paths: z.array(z.string().min(1)).min(1).describe('文件的绝对路径') }, annotations: { readOnlyHint: true } }, (a) => {
  // 工人的工作目录在数据目录里，他做出来的文件要能交。
  const trees = join(dataDir, 'worktrees');
  const real = uploadFiles(a.paths, { home: homedir(), dataDir, cwd: existsSync(trees) ? trees : null });
  if (typeof real === 'string') return text(JSON.stringify({ status: 'rejected', reason: real, retry: false }), true);
  const files = real.map((path) => { const { size } = statSync(path); return { path, name: basename(path), bytes: size, size: sizeText(size) }; });
  const quick = (...args: string[]) => spawnSync(command as string, [...prefix, ...args], { encoding: 'utf8', timeout: 5_000 }).stdout?.trim() ?? '';
  const name = quick('name', a.app) || a.app;
  const list = files.map((f) => `${f.path}（${f.size}）`).join('、');
  const these = files.length > 1 ? `这 ${files.length} 个文件` : '这个文件';
  // 选择框可能弹得慢，闸门先看见了、这里还不知道：现问一次。带坐标的 probe 不动焦点。
  const panel = panels.has(a.app) || quick('probe', a.app, windowOf(a.app), '0', '0').includes('"panel"');
  const ask = panel ? `请在 ${name} 弹出的文件选择框里选${these}：${list}。可以把文件拖进选择框，或按 ⌘⇧G 粘贴路径，再点「打开」。好了告诉我。`
    : `请把${these}拖进 ${name} 里的上传区，弹出了文件选择框就在框里选：${list}。好了告诉我。`;
  return text(JSON.stringify({ status: 'needs_owner', reason: panel ? 'file_panel' : 'drop_zone', app: a.app, files, ask,
    next: '主人看不到这个返回：先在回话里把 ask 整句写出来，文件的完整路径不能省，再结束这一轮，别再点。工人就在消息最后单独一行写 YUAN_QUESTION: 加 ask。主人说好了，先 ui_tree 或 screenshot 看到文件名，再从这一步接着做', retry: false }));
});
// 光标那个子进程会把这里吊着不退：core 没了就跟着退。
process.stdin.on('close', () => { closeMenu(); process.exit(0); });
await server.connect(new StdioServerTransport());
