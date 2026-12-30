// core 自带的「电脑操控」：一个很薄的 stdio MCP 服务，每个动作转给 Swift 助手（main.swift 那几个文件）。
// 两条路：读得到无障碍树的应用按元素操作；读不到的（微信这类）走截图加坐标。都在后台做，不动主人的鼠标、不换最前的应用。
// 主人自己的浏览器也是一个应用，照样按元素操作：点了名就在那个浏览器里做，用他自己的登录。
// 用法：node server.ts <截图目录> <助手命令…>（助手命令在测试里可以是 node 跑一个假脚本）。
import { randomInt, randomUUID } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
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

// _meta 给 core 看：这次停在哪扇窗、哪个网址，闸门照它判。
type Reply = { content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]; isError?: boolean; _meta?: { window: number; page: string } };
// 助手失败时那句话（没权限、没窗口、没装）原样回给模型，让它照实说，不卡住。
function run(args: string[], done: (out: string) => Reply = (out) => ({ content: [{ type: 'text', text: out }] })): Reply {
  invalidate();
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
// 引用带快照号，只认最新一份树里的：地板闸门也只查最新一份快照，两边才对得上。助手不留状态，引用里的路径它每次现走。
let snap = randomInt(1_000_000_000);
let latest: { app: string; target: string; refs: Map<string, Node> } | undefined;
let shot: { app: string; target: string; id: string; origin: number[] } | undefined;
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

function tree(app: string, under?: Node, expected = ''): Reply {
  return run(['tree', app, under?.ref ?? '', expected, windowOf(app)], (out) => {
    const { nodes, cut, target, window, page } = JSON.parse(out) as { nodes: Node[]; cut: boolean; target: string; window: number; page: string };
    if (expected && expected !== target) return failure('blocked', '目标窗口变了，先 ui_tree');
    // 窗口在别的桌面或被收起时系统一个窗口都不给，截图也一样看不到，得先切过来。
    if (!under && nodes.length === 0) return failure('blocked', '这个应用现在没有窗口在当前桌面上，先 open_app 把它打开再 ui_tree；还是没有就是在别的桌面，问主人要不要切过去（open_app 带 front）');
    if (!nodes.some((n) => n.act)) return failure('blocked', '读不到这个应用的界面元素，改用 screenshot 看图、click 按坐标点');
    if (!target) return failure('blocked', '无法确认窗口');
    uncertain = false; panels.delete(app); seen = 'tree'; used(app, window);
    snap += 1;
    const shown = nodes.slice(0, LINES);
    latest = { app, target, refs: new Map(shown.map((n) => [`s${snap}:${n.ref}`, n])) };
    const lines = shown.map((n) => `${'  '.repeat(n.d)}- ${n.role}${n.name ? ` ${JSON.stringify(n.name)}` : ''} [ref=s${snap}:${n.ref}]${n.value ? `: ${n.value.replace(/[\r\n]/g, ' ')}` : ''}`);
    if (nodes.length > LINES) lines.push(`（还有 ${nodes.length - LINES} 行没列出；ui_tree 带 ref 只读那一块）`);
    else if (cut) lines.push('（元素太多，只走了一部分；ui_tree 带 ref 只读那一块）');
    if (page) lines.unshift(`- Page URL: ${page}`);
    watch(window);
    return { ...text(lines.join('\n')), _meta: { window, page } };
  });
}
function shoot(app: string, head: object = {}): Reply {
  const id = randomUUID();
  const file = join(shots as string, 'shot-' + id + '.png');
  return run(['shot', app, file, windowOf(app)], (out) => {
    const { size, target, origin, window, page } = JSON.parse(out);
    if (!target) return failure('blocked', '无法确认截图窗口');
    const data = readFileSync(file).toString('base64');
    unlinkSync(file);
    shot = { app, id, target, origin };
    uncertain = false; panels.delete(app); seen = 'shot'; used(app, window); watch(window);
    return { content: [{ type: 'text', text: JSON.stringify({ ...head, shot: id, size, target, ...(page && { page }) }) }, { type: 'image', data, mimeType: 'image/png' }], _meta: { window, page } };
  });
}
// 做完带回新界面，省得模型每一步都再读一次。系统收下不等于办成了，这句话要跟着界面一起给。
// 说不准的（unknown、partial）不带界面、直接停：没有证据就不能把整个动作再发一遍。
const LOOK = '系统收下了，有没有生效看现在的界面；没生效先弄清原因，别照样再来一遍';
function action(args: string[], after?: (head: object) => Reply): Reply {
  return run(args, (out) => {
    const result = out.startsWith('{') ? JSON.parse(out) : { status: 'unknown', delivery: out };
    if (!['verified', 'accepted', 'unknown', 'partial', 'blocked', 'rejected'].includes(result.status)) return failure('unknown', '无法确认操作结果');
    const head = { ...result, retry: false, ...(result.status === 'accepted' && { note: LOOK }) };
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
const withTree = (app: string, target?: string) => (head: object): Reply => {
  const next = tree(app, undefined, target);
  return next.isError || panels.has(app) ? next : { ...next, ...text(`${JSON.stringify(head)}\n${next.content.map((c) => (c.type === 'text' ? c.text : '')).join('')}`) };
};

async function act(a: { app: string; ref: string }, verb: string, extra: string[]) {
  const n = latest?.app === a.app ? latest.refs.get(a.ref) : undefined;
  if (!n || !latest) return stale();
  const { target } = latest;
  await point(n.at, target);
  // 点完可能弹新窗、换大小：没点名窗口的，读现在最前面的那扇，不要求还是原来那扇。
  return action([verb, a.app, n.ref, n.role, n.name, ...extra, target], withTree(a.app));
}

const bound = { target: z.string(), fingerprint: z.string() };
const effect = z.enum(EFFECTS).describe(EFFECT_ABOUT);
function deliver(a: { app: string; target: string; fingerprint: string }, verb: string, extra: string[]) {
  if (uncertain) return failure('blocked', '上一步结果未确认，禁止重放，先重新观察');
  return action([verb, a.app, ...extra, a.target, a.fingerprint], (head) => shoot(a.app, head));
}

const app = z.string().min(1).describe('应用的 bundle id，如 com.apple.calculator；不知道就先 list_apps');
const server = new McpServer({ name: 'computer', version: '1' });
server.registerTool('list_apps', { description: '本机装了哪些应用、哪些正在跑：每行 名字、bundle id', annotations: { readOnlyHint: true } }, () =>
  run(['apps'], (out) => ({ content: [{ type: 'text', text: (JSON.parse(out) as { name: string; bundle: string; running: boolean }[])
    .map((a) => `${a.name}\t${a.bundle}${a.running ? '\t在跑' : ''}`).join('\n') }] })));
server.registerTool('open_app', { description: '打开这个应用。默认在后台开，主人眼前的窗口不换；主人明说要切过去、要看着它时才带 front', inputSchema: { app, front: z.boolean().optional() } }, (a) => { chosen.delete(a.app); return action([a.front ? 'front' : 'open', a.app]); });
server.registerTool('list_browsers', { description: '主人自己的浏览器有哪些：名字、bundle id、哪个最近在用（recent）、哪个是默认。带 app 再列这个浏览器开着的窗口（window）、正显示的网址和标签页。'
  + '主人点名了浏览器（「我的 Chrome」「Safari 里」「ego」）或者指着他开着的页面（「我现在这个网页」就是 recent 那个）时用它找准是哪个、哪扇窗，再用 ui_tree 带 app 和 window 操作，用的是主人自己的登录；没点名的上网用 browser_ 开头那些',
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
const window = z.number().int().optional().describe('哪扇窗口（list_browsers 给的 window）；给过一次就一直认它，不给就是这个应用最前面那扇');
const observe = (a: { app: string; window?: number }) => { if (a.window !== undefined) chosen.set(a.app, a.window); };
server.registerTool('ui_tree', { description: '读这个应用一扇窗口里能点、能填、带字的界面元素，每行一个带 ref。操作应用先用它：读得到就用 click_element、type_into；读不到再用 screenshot 加 click。都在后台做，不动主人的鼠标', inputSchema: { app, window, ref: ref.optional().describe('只读这个元素底下（树太长被截断时用）') }, annotations: { readOnlyHint: true } }, (a) => {
  if (a.ref === undefined) { observe(a); return tree(a.app); }
  const n = latest?.app === a.app ? latest.refs.get(a.ref) : undefined;
  return n ? tree(a.app, n, latest?.target) : stale();
});
server.registerTool('click_element', { description: '点 ui_tree 里的一个元素（按钮、链接、菜单项、输入区…）；做完带回新界面', inputSchema: { app, ref, effect } }, (a) =>
  act(a, 'press', []));
server.registerTool('type_into', { description: '把 ui_tree 里一个输入框的内容换成这段文字，submit 为 true 再回车提交，这时要带 effect；做完带回新界面', inputSchema: { app, ref, text: z.string(), submit: z.boolean().optional(), effect: effect.optional() } }, (a) =>
  act(a, 'set', [a.text, a.submit ? '1' : '0']));
server.registerTool('screenshot', { description: '截这个应用一扇窗口的图，被别的窗口挡住也截得到。click 的坐标就是这张图上的像素坐标，左上角是 (0,0)', inputSchema: { app, window }, annotations: { readOnlyHint: true } }, (a) => { observe(a); return shoot(a.app); });
server.registerTool('scroll', { description: '在这个应用的窗口里滚动，做完带回新界面。不给位置就滚窗口正中；分栏的给 ref（ui_tree 里那一栏的元素）或 x、y（最近一张截图上的坐标）', inputSchema: { app, direction: z.enum(['up', 'down']), pages: z.number().positive().max(10).default(1).describe('滚几屏'), ref: ref.optional(), x: z.number().optional(), y: z.number().optional() } }, (a) => {
  const n = latest?.app === a.app && a.ref ? latest.refs.get(a.ref) : undefined;
  if (a.ref && !n) return stale();
  const target = (latest?.app === a.app ? latest : shot?.app === a.app ? shot : undefined)?.target ?? '';
  const back = seen;
  return action(['scroll', a.app, a.direction, String(a.pages), String(a.x ?? ''), String(a.y ?? ''), n?.ref ?? '', target],
    back === 'tree' ? withTree(a.app) : (head) => shoot(a.app, head));
});
server.registerTool('click', { description: '按坐标点一下（坐标取自最近一张截图），做完带回新截图；ui_tree 读得到时用 click_element', inputSchema: { app, ...bound, shot: z.string().describe('最近一张截图的 shot 编号'), element: z.string().min(1).describe('点的是什么，照截图上看到的写，如「发送按钮」；要问主人时给他看'), effect, x: z.number(), y: z.number() } }, async (a) => {
  if (shot?.app !== a.app || shot.id !== a.shot || shot.target !== a.target) return failure('blocked', '截图过期，先 screenshot');
  if (!uncertain) await point([(shot.origin[0] as number) + a.x, (shot.origin[1] as number) + a.y], a.target);
  return deliver(a, 'click', [String(a.x), String(a.y)]);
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
process.stdin.on('close', () => process.exit(0));
await server.connect(new StdioServerTransport());
