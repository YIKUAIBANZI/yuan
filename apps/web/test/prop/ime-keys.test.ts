import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, test, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('../intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { NameEdit } from '../../src/agent-pane.tsx';
import { BotRole } from '../../src/bot-role.tsx';
import { BrainPage } from '../../src/brain-page.tsx';
import { BridgeDesk } from '../../src/bridge-mail.tsx';
import { ChatHead } from '../../src/chat-head.tsx';
import { Pairing } from '../../src/bridge-pairing.tsx';
import { FilePreview } from '../../src/file-preview.tsx';
import { NotebookForm } from '../../src/notebook-form.tsx';
import { RunPage } from '../../src/run-page.tsx';
import { AppPicker } from '../../src/settings/app-picker.tsx';
import { ConnectorPage } from '../../src/settings/connector-page.tsx';
import { OwnerRow } from '../../src/settings/owner.tsx';
import { AddRow, InlineEdit } from '../../src/settings/parts.tsx';
import { SettingsSheet } from '../../src/settings/sheet.tsx';
import { Sidebar } from '../../src/sidebar.tsx';
import { SideRows } from '../../src/side-rows.tsx';
import { AddTask } from '../../src/tasks-pane.tsx';
import { useWindowEvents } from '../../src/use-window.ts';
import { Welcome } from '../../src/welcome.tsx';
import { mount, nodes, renderHook, text, type El } from '../intro-harness.ts';
import { everyOne, product } from '../../../core/test/prop/kit.ts';
import { json, side, tick, world } from './board-kit.ts';

afterEach(() => vi.unstubAllGlobals());

type Page = ReturnType<typeof mount>;
type Box = { page: Page; find: () => El; log: string[] };
const all = (page: Page) => nodes(page.tree);
const byLabel = (page: Page, label: string) => () => all(page).find(e => e.props['aria-label'] === label && e.props.onKeyDown) as El;
const press = (page: Page, label: string) => { (all(page).find(e => text(e) === label && e.props.onClick)?.props.onClick as () => void)(); };

/** 看板外的东西全换成记账的：发出去的写请求、回调、对框本身动的手都进 log。 */
function rig() {
  const log: string[] = [];
  const spy = (name: string) => (...args: unknown[]) => { log.push(`${name} ${JSON.stringify(args) ?? ''}`); return Promise.resolve(null); };
  const rows: Record<string, unknown> = {
    '/api/settings/owner': { name: '' }, '/api/activities/r1': { id: 'r1', title: 't', source: 'chat', state: 'done', at: '2026-12-01T00:00:00Z', rounds: [], tasks: [], result: null, rating: null, note: '', rate_id: 'x' },
    '/api/settings/computer/apps': { apps: [{ bundle: 'a.b', name: '备忘录', running: false }] },
    '/api/settings/mcp': { servers: [], catalog: [], modes: [] }, '/api/settings/search': { services: [] }, '/api/files/f1': { id: 'f1', name: 'a.bin', exists: true, size: 1 }, '/api/bridge?provider=muse': { contact: { state: 'verified', connection: 'c' }, items: [] },
  };
  const read = async (path: string, init?: RequestInit) => {
    if (init?.method) { log.push(`write ${path}`); return json({ error: '不行' }, 404); }
    return path in rows ? json(rows[path]) : json({ error: '' }, 404);
  };
  const element = () => new Proxy({ children: [] as unknown[], scrollTop: 0, value: '' } as Record<string, unknown>, { get: (t, k: string) => k in t ? t[k]
    : ['blur', 'focus', 'requestSubmit'].includes(k) ? () => log.push(k) : k === 'querySelector' || k === 'closest' ? () => null : k === 'querySelectorAll' ? () => [] : () => {} });
  const media = { matches: false, addEventListener() {}, removeEventListener() {} };
  vi.stubGlobal('window', { setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true, matchMedia: () => media, open: () => null });
  vi.stubGlobal('document', { addEventListener() {}, removeEventListener() {}, getElementById: () => null, querySelector: () => null, activeElement: null, visibilityState: 'visible' });
  vi.stubGlobal('requestAnimationFrame', (f: () => void) => { f(); return 0; });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.stubGlobal('EventSource', class { addEventListener() {} close() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('fetch', read);
  return { log, spy, read, element };
}
type Rig = ReturnType<typeof rig>;
const start = <P extends Record<string, unknown>>(r: Rig, component: (p: P) => unknown, props: P) => mount(component as never, props as never, { dom: r.element, opaque: [ChatHead, Pairing] }) as Page;
const ctx = (r: Rig) => ({ read: r.read, stamp: 0, channels: [] });
const emptyList = { list: [], ready: true, find: () => null, folded: () => false, fold() {}, unread: () => false, agents: [] };

/** 每个能打字又自己接回车的框：怎么走到它面前、里面先放什么字。 */
const boxes: Record<string, (r: Rig) => Promise<Box>> = {
  主输入框: async (r) => {
    const { core, open } = world();
    core.hold = call => { r.log.push(`write ${call.path}`); return undefined; };
    const board = await open();
    board.composer().onDraft('字'); await tick(board);
    const find = () => ({ props: { onKeyDown: (e: unknown) => board.composer().onKeyDown(e as never), value: board.composer().draft } }) as unknown as El;
    return { page: { get tree() { return find(); }, settle: () => tick(board) } as unknown as Page, find, log: r.log };
  },
  左栏搜索: async (r) => {
    const page = start(r, Sidebar as never, { team: { count: 0, names: [] }, mode: 'open', searchAsk: 0, onToggle: null, resize: { width: null, set() {}, collapse() {}, board: { current: null }, room: () => 900 },
      avatar: 'idle', name: '元', last: null, signals: { waiting: 0, fresh: 0 }, conv: 'main', onOpen: r.spy('open'), convs: emptyList, onSide() {}, onNewConversation() {}, onNewBot: null, onBridge: r.spy('bridge'),
      read: r.read, brain: null, tasks: [{ id: 't', title: '字' }], onSearch() {}, schedules: [], threads: [], channels: [], onTask: r.spy('task'), onFile() {}, onSchedule() {}, onThread() {}, onMessage() {}, onSettings() {}, onTasks() {} });
    return { page, find: byLabel(page, '搜索'), log: r.log };
  },
  对话改名: async (r) => {
    const page = start(r, SideRows as never, { list: [side('s1', { kind: 'agent', title: '旧名' })], current: 'main',
      acts: { open() {}, rename: r.spy('rename'), pin: r.spy('pin'), unread: () => false, archive: r.spy('archive') } });
    press(page, '改名'); await page.settle();
    return { page, find: byLabel(page, '新名字'), log: r.log };
  },
  设置搜索: async (r) => {
    const page = start(r, SettingsSheet as never, { open: true, at: null, onClose: r.spy('close'), ctx: ctx(r) });
    await page.settle();
    return { page, find: byLabel(page, '搜索设置'), log: r.log };
  },
  添加应用搜索: async (r) => {
    const page = start(r, AppPicker as never, { read: r.read, picked: [], onToggle: r.spy('toggle') });
    (all(page).find(e => e.props.role === 'dialog')?.props.onToggle as (e: unknown) => void)({ nativeEvent: { newState: 'open' } });
    await page.settle();
    return { page, find: byLabel(page, '搜索应用'), log: r.log };
  },
  称呼: async (r) => {
    const page = start(r, OwnerRow as never, { ctx: ctx(r) });
    await page.settle();
    return { page, find: () => all(page).find(e => e.props.id === 'owner-name') as El, log: r.log };
  },
  就地改字: async (r) => {
    const page = start(r, InlineEdit as never, { value: '旧', label: '这一条', onSave: r.spy('save') });
    return { page, find: byLabel(page, '这一条'), log: r.log };
  },
  添加一行: async (r) => {
    const page = start(r, AddRow as never, { label: '添加', hint: 'h', onAdd: r.spy('add') });
    (all(page).find(e => e.props.className === 'set-add')?.props.onClick as () => void)(); await page.settle();
    return { page, find: () => all(page).find(e => e.type === 'input') as El, log: r.log };
  },
  任务页添加框: async (r) => {
    const page = start(r, AddTask as never, { onAdd: r.spy('add') });
    return { page, find: byLabel(page, '添加任务'), log: r.log };
  },
  模型显示名: async (r) => {
    const view = { id: 'claude', label: '旧', name: 'Claude', kind: 'cli', icon: '', models: [], off: false };
    const page = start(r, BrainPage as never, { brain: { clearError() {}, error: null, rename: r.spy('rename'), refreshClaude: r.spy('refresh') }, view, onBack() {} });
    return { page, find: () => all(page).find(e => e.props.id === 'label-claude') as El, log: r.log };
  },
  元的名字: async (r) => {
    const page = start(r, NameEdit as never, { name: '元', onRename: r.spy('rename') });
    return { page, find: byLabel(page, '名字'), log: r.log };
  },
  岗位检查清单: async (r) => {
    const page = start(r, BotRole as never, { bot: { id: 'b', role: 'r', notes: '', checks: '一\n二' }, bots: { patch: r.spy('patch') }, onBack: r.spy('back') });
    return { page, find: byLabel(page, '第 2 条检查'), log: r.log };
  },
  活动批注: async (r) => {
    const page = start(r, RunPage as never, { id: 'r1', seed: null, read: r.read, timezone: 'Asia/Shanghai', hasTask: () => false, onBack() {}, onFile() {}, onTask() {}, onJump() {}, onMarked() {} });
    await page.settle();
    const find = () => all(page).find(e => e.type === 'textarea' && e.props.onKeyDown) as El;
    return { page, find, log: r.log };
  },
  引用评论: async (r) => {
    const page = start(r, FilePreview as never, { id: 'f1', read: r.read, open: true, onBack() {}, onSay: r.spy('say'), quotes: [{ id: 'q1', text: '引', note: '' }], onQuotes: r.spy('quotes') });
    await page.settle();
    return { page, find: byLabel(page, '评论'), log: r.log };
  },
  随记待办: async (r) => {
    const page = start(r, NotebookForm as never, { mode: 'todo', row: undefined, today: '2026-12-01', timezone: 'Asia/Shanghai', pending: [], busy: false, save: r.spy('save'), onClose: r.spy('close') });
    return { page, find: byLabel(page, '待办内容'), log: r.log };
  },
  初识称呼: async (r) => {
    const page = start(r, Welcome as never, { at: { step: 'name', next: r.spy('next') }, brain: {}, read: r.read, onSend() {} });
    await page.settle();
    return { page, find: byLabel(page, '你的称呼'), log: r.log };
  },
  自定义连接器: async (r) => {
    const page = start(r, ConnectorPage as never, { ctx: ctx(r), page: ':custom {}', nav: { back: r.spy('back'), land() {}, push() {}, swap() {} } });
    await page.settle();
    return { page, find: byLabel(page, '链接、命令或配置'), log: r.log };
  },
  给外部AI发消息: async (r) => {
    const page = start(r, BridgeDesk as never, { read: r.read, target: 'muse', name: '元', expand: null, tasks: null });
    await page.settle();
    return { page, find: byLabel(page, '消息正文'), log: r.log };
  },
};

const marks = { 组字中: { isComposing: true, keyCode: 13 }, 只剩229: { isComposing: false, keyCode: 229 }, 两样都有: { isComposing: true, keyCode: 229 } } as const;
type Mark = keyof typeof marks;
const presses = { 回车: { key: 'Enter', metaKey: false }, 命令回车: { key: 'Enter', metaKey: true }, Esc: { key: 'Escape', metaKey: false } } as const;
type Press = keyof typeof presses;
// 浏览器自己会拿回车交表单的框：挡住默认动作才算没提交。
const FORM = ['添加一行', '任务页添加框'];
// 要搜得到东西回车才有事做。
const TYPED: Record<string, string> = { 设置搜索: '用', 岗位检查清单: '' };

/** 打上字、按一下，返回这一下带出来的所有动静。 */
async function effects(name: string, key: Press, mark: Mark | null): Promise<{ did: string[]; blocked: boolean }> {
  const r = rig();
  const box = await (boxes[name] as (r: Rig) => Promise<Box>)(r);
  expect(box.find(), `没找到「${name}」`).toBeTruthy();
  const change = box.find().props.onChange as ((e: unknown) => void) | undefined;
  change?.({ target: { value: TYPED[name] ?? '新字', selectionStart: 2 } });
  await box.page.settle();
  r.log.length = 0;
  const before = String(box.find().props.value);
  let blocked = false; const own: string[] = [];
  const how = mark ? marks[mark] : { isComposing: false, keyCode: key === 'Esc' ? 27 : 13 };
  (box.find().props.onKeyDown as (e: unknown) => void)({ ...presses[key], shiftKey: false, ctrlKey: false, keyCode: how.keyCode, nativeEvent: { isComposing: how.isComposing },
    currentTarget: { blur: () => own.push('blur'), value: '新字', selectionStart: 0, selectionEnd: 0 }, preventDefault: () => { blocked = true; }, stopPropagation() {} });
  await box.page.settle();
  const after = all(box.page).length ? String(box.find()?.props.value) : before;
  return { did: [...r.log, ...own, ...after === before ? [] : [`框里的字 ${before} → ${after}`]], blocked };
}
const quiet = async (name: string, key: Press, mark: Mark) => {
  const got = await effects(name, key, mark);
  expect(got.did, `${name} ${key} ${mark}`).toEqual([]);
  if (FORM.includes(name) && key !== 'Esc') expect(got.blocked, `${name} ${mark} 没挡住交表单`).toBe(true);
};

// 眼下就红的组合，单列在下面。
const ESC_LEAKS = ['对话改名', '称呼', '就地改字', '添加一行', '元的名字', '模型显示名'];
const broken = (name: string, key: Press, mark: Mark) => key === 'Esc' ? ESC_LEAKS.includes(name) : name === '给外部AI发消息' && mark === '只剩229';

it('每个输入框里，选词时的回车和 Esc 什么都不提交、不取消', async () => {
  let n = 0;
  for (const [name, key, mark] of product(Object.keys(boxes), Object.keys(presses) as Press[], Object.keys(marks) as Mark[])) {
    if (broken(name, key, mark)) continue;
    n++; await quiet(name, key, mark);
  }
  expect(n).toBe(Object.keys(boxes).length * 9 - ESC_LEAKS.length * 3 - 2);
});

it('同样这些框，不在组字时的回车确实有动作', async () => {
  for (const name of Object.keys(boxes)) {
    if (FORM.includes(name)) { expect((await effects(name, '回车', null)).blocked, name).toBe(false); continue; }
    const enter = await effects(name, '回车', null); const meta = await effects(name, '命令回车', null);
    expect(enter.did.length + meta.did.length + Number(enter.blocked) + Number(meta.blocked), name).toBeGreaterThan(0);
  }
});

test.fails('给外部 AI 发消息的框，只带 229 的选词回车也不发送', async () => { await quiet('给外部AI发消息', '回车', '只剩229'); });

test.fails('对话改名、称呼、就地改字、添加行、元的名字、模型显示名里，组字时按 Esc 也不取消编辑', async () => {
  for (const [name, mark] of product(ESC_LEAKS, Object.keys(marks) as Mark[])) await quiet(name, 'Esc', mark);
});

function escapeOnWindow(mark: Mark | null): number {
  rig();
  let onKey: (e: unknown) => void = () => {}; let backs = 0;
  vi.stubGlobal('window', { addEventListener: (type: string, f: (e: unknown) => void) => { if (type === 'keydown') onKey = f; }, removeEventListener() {} });
  vi.stubGlobal('HTMLElement', function HTMLElement() {});
  const hook = renderHook(() => useWindowEvents({ setWorkspaceOpen() {}, composerRef: { current: null }, boardRef: { current: null }, peek: false, setPeek() {} }));
  hook.result.backRef.current = () => { backs++; };
  const how = mark ? marks[mark] : { isComposing: false, keyCode: 27 };
  onKey({ key: 'Escape', target: null, defaultPrevented: false, metaKey: false, ctrlKey: false, altKey: false, ...how, preventDefault() {} });
  return backs;
}
it('组字中的 Esc 到了整页上不退右栏，平常的 Esc 退', () => {
  expect(escapeOnWindow(null)).toBe(1);
  expect(everyOne(['组字中', '两样都有'] as const, mark => expect(escapeOnWindow(mark)).toBe(0))).toBe(2);
});
test.fails('只带 229 的选词 Esc 到了整页上也不退右栏', () => { expect(escapeOnWindow('只剩229')).toBe(0); });

it('源码里每个自己接按键提交的输入框所在文件，上面都覆盖到了', () => {
  const src = join(import.meta.dirname, '../../src');
  const found = (readdirSync(src, { recursive: true }) as string[]).filter(f => f.endsWith('.tsx') && /key(\.| [!=]== ')['A-Za-z]*Enter/.test(readFileSync(join(src, f), 'utf8'))).sort();
  expect(found).toEqual(['agent-pane.tsx', 'bot-role.tsx', 'brain-page.tsx', 'bridge-mail.tsx', 'file-preview.tsx', 'notebook-form.tsx', 'run-page.tsx', 'settings/app-picker.tsx',
    'settings/connector-page.tsx', 'settings/owner.tsx', 'settings/parts.tsx', 'settings/sheet.tsx', 'side-rows.tsx', 'sidebar.tsx', 'tasks-pane.tsx', 'welcome.tsx']);
});
