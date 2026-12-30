import { afterEach, beforeEach, expect, it, test, vi } from 'vitest';

vi.mock('react', async original => {
  const actual = await original<typeof import('react')>();
  const { fakeHooks } = await import('../intro-hooks.ts');
  return { ...actual, ...fakeHooks(actual) };
});
import { useProfile } from '../../src/agent-pane.tsx';
import { useBrain } from '../../src/brain.tsx';
import { useAutosave } from '../../src/autosave.tsx';
import { FilePreview } from '../../src/file-preview.tsx';
import { MemoryPage } from '../../src/memory-pane.tsx';
import { DocPage } from '../../src/doc-page.tsx';
import { ChannelDetail, channelAction, channelLogin } from '../../src/settings/channel-page.tsx';
import { SECTIONS, type SettingsContext } from '../../src/settings/sheet.tsx';
import { useConnectors } from '../../src/settings/use-connectors.ts';
import { useSettings } from '../../src/settings/use-settings.ts';
import { mount, nodes, renderHook, text } from '../intro-harness.ts';
import { forAll, product } from '../../../core/test/prop/kit.ts';
import { deferred, json } from './board-kit.ts';
import { fakeStorage } from './fake-storage.ts';

type Read = (path: string, init?: RequestInit) => Promise<Response>;
const loose: unknown[] = [];
const note = (why: unknown) => { loose.push(why); };
let others: NodeJS.UnhandledRejectionListener[] = [];
beforeEach(() => {
  loose.length = 0;
  others = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', note);
  const listen = { addEventListener() {}, removeEventListener() {} };
  vi.stubGlobal('window', { setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {}, open: () => null, ...listen });
  vi.stubGlobal('document', { getSelection: () => null, hidden: false, querySelector: () => null, getElementById: () => null, ...listen });
  vi.stubGlobal('localStorage', fakeStorage());
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => {});
});
afterEach(() => {
  process.removeListener('unhandledRejection', note);
  for (const l of others) process.on('unhandledRejection', l);
  vi.unstubAllGlobals();
});
// 未捕获的拒绝要过一拍事件循环才报得出来。
const turns = async (n = 3) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };

const READ_FAILS = {
  拒绝: () => Promise.reject(new TypeError('Failed to fetch')),
  '400': () => Promise.resolve(json({ error: '不行' }, 400)),
  '404': () => Promise.resolve(json({ error: '没有' }, 404)),
  '500': () => Promise.resolve(json({ error: '坏了' }, 500)),
  非JSON: () => Promise.resolve(new Response('<html>', { status: 200 })),
  '502非JSON': () => Promise.resolve(new Response('<html>', { status: 502 })),
} satisfies Record<string, () => Promise<Response>>;
const FAILS = Object.keys(READ_FAILS) as (keyof typeof READ_FAILS)[];
const ctx = (read: Read): SettingsContext => ({
  theme: 'system', setTheme() {}, color: 'lilac', setColor() {}, showBrain: false, setShowBrain() {}, showSteps: false, setShowSteps() {}, read, channels: [], mergeChannel() {}, onProfileChanged() {}, stamp: 0,
  brain: { data: null } as never, profile: { profile: 'loading', peek: {} } as never,
});
const nav = { push() {}, swap() {}, back() {}, land() {} };

it('设置里现读数据的每个分区，读失败的任何一种都写读取失败，没有漏掉的异常', async () => {
  const ids = ['usage', 'connectors', 'desktop', 'skills', 'access', 'channels', 'archive'];
  let cases = 0;
  for (const [id, kind] of product(ids, FAILS)) {
    // 404 是这一版 core 没带这个功能，分区按没有画，不算读不出来。
    const section = SECTIONS.find(s => s.id === id);
    if (!section) throw new Error(id);
    // 只让读失败；用量页一打开会顺手发一次刷新。
    const read = vi.fn<Read>((_path, init) => init?.method === 'POST' ? Promise.resolve(new Response(null, { status: 204 })) : READ_FAILS[kind]());
    const context = ctx(read);
    const page = mount(() => section.render(context, nav), {});
    await turns(); await page.settle();
    expect(read).toHaveBeenCalled();
    if (kind !== '404') expect(text(page.tree), `${id} ${kind}`).toContain('读取失败');
    page.unmount();
    expect(loose, `${id} ${kind}`).toEqual([]);
    cases++;
  }
  expect(cases).toBe(ids.length * FAILS.length);
});

it('读过一次之后再读怎么失败，手上的数据都留着', async () => {
  let cases = 0;
  await forAll(d => d.list(() => d.pick(FAILS.filter(k => k !== '404')), 1, 4), async kinds => {
    let next: () => Promise<Response> = () => Promise.resolve(json({ v: 1 }));
    const read: Read = () => next();
    const hook = renderHook(() => useSettings<{ v: number }>(read, '/api/x', 0));
    await hook.result.reload();
    for (const kind of kinds) {
      next = READ_FAILS[kind];
      await hook.result.reload(); await turns(1);
      expect(hook.result.data).toEqual({ v: 1 });
      expect(hook.result.failed).toBe(false);
      cases++;
    }
    expect(loose).toEqual([]);
  }, { runs: 60 });
  expect(cases).toBeGreaterThan(60);
});

it('资料页和文件预览的读取怎么失败，都停在读取失败，没有漏掉的异常', async () => {
  let cases = 0;
  for (const kind of FAILS) {
    const read: Read = () => READ_FAILS[kind]();
    const profile = renderHook(() => useProfile(read, 'a', true));
    await turns(); await turns();
    expect(profile.result.profile, kind).toBe('failed');
    for (const [name, stage] of product(['a.txt', 'a.md', 'a.png'], ['meta', 'raw'])) {
      // 图片的原文件由 <img> 自己读，没有第二次请求可失败。
      if (stage === 'raw' && name === 'a.png') continue;
      // 正文是什么就显示什么，200 加任意内容不算失败。
      if (stage === 'raw' && kind === '非JSON') continue;
      const reads: Read = path => stage === 'raw' && !path.endsWith('/raw') ? Promise.resolve(json({ id: 'f', name, size: 3, exists: true })) : READ_FAILS[kind]();
      const page = mount(FilePreview as never, { id: 'f', read: reads, open: true, onBack() {}, onSay() {}, quotes: [], onQuotes() {} } as never);
      await turns(); await page.settle();
      if (!(name === 'a.png' && stage === 'meta') || kind !== '404') expect(text(page.tree), `${name} ${stage} ${kind}`).toContain('读取失败');
      page.unmount(); cases++;
    }
    expect(loose, kind).toEqual([]);
  }
  expect(cases).toBeGreaterThan(20);
});

async function memoryWith(kind: keyof typeof READ_FAILS) {
  const read: Read = () => READ_FAILS[kind]();
  const page = mount(MemoryPage as never, { stamp: '0', introStamp: '0', read, threads: [], name: '元', forgets: [], onBack() {}, onJump() {}, onForget() {}, onIntro() {}, onSaved() {} } as never, { opaque: [DocPage] });
  await turns(); await page.settle();
  // 档案和偏好两份文档读不到要说，不能留一片空白。
  expect(text(page.tree).split('读取失败').length - 1, kind).toBe(2);
  page.unmount();
}

it('记忆页被拒绝访问时只是少画几块', async () => {
  for (const kind of ['400', '404', '500', '502非JSON'] as const) await memoryWith(kind);
  expect(loose).toEqual([]);
});

test('记忆页断网或回的不是 JSON 时没有漏掉的异常', async () => {
  for (const kind of ['拒绝', '非JSON'] as const) await memoryWith(kind);
  expect(loose).toEqual([]);
});

it('模型页读取断网或被拒时停止转圈并给出原因', async () => {
  let cases = 0;
  for (const kind of FAILS.filter(k => k !== '非JSON')) {
    const brain = renderHook(() => useBrain(() => READ_FAILS[kind]()));
    brain.result.refresh(); await turns();
    expect([brain.result.loading, typeof brain.result.loadError], kind).toEqual([false, 'string']);
    cases++;
  }
  expect(cases).toBe(FAILS.length - 1);
  expect(loose).toEqual([]);
});

test('模型页读到的不是 JSON 时也停止转圈', async () => {
  const brain = renderHook(() => useBrain(() => READ_FAILS['非JSON']()));
  brain.result.refresh(); await turns();
  expect(brain.result.loading).toBe(false);
});

it('任意几次重读、换地址、任意兑现顺序，最后显示的都是最后发出那次读到的', async () => {
  let stale = 0; let settled = 0;
  await forAll(d => d.list(() => ({ op: d.pick(['reload', 'stamp', 'path', 'answer', 'answer', 'answer'] as const), at: d.int(0, 5), ok: d.bool() }), 2, 14), async steps => {
    type Ask = { n: number; answer: (ok: boolean) => void };
    const open: Ask[] = []; let issued = 0;
    const read: Read = () => {
      const d = deferred<Response>(); const n = ++issued;
      open.push({ n, answer: ok => d.resolve(ok ? json({ n }) : json({}, 500)) });
      return d.promise;
    };
    let path = '/a'; let stamp = 0;
    const hook = renderHook(() => useSettings<{ n: number }>(read, path, stamp));
    let data: { n: number } | null = null; let failed = false;
    const answer = async (at: number, ok: boolean) => {
      const [ask] = open.splice(at % open.length, 1) as [Ask];
      if (ask.n === issued) { if (ok) { data = { n: ask.n }; failed = false; } else if (data === null) failed = true; settled++; } else stale++;
      ask.answer(ok); await turns(1);
    };
    for (const step of steps) {
      if (step.op === 'reload') void hook.result.reload();
      else if (step.op === 'stamp') { stamp++; hook.redraw(); }
      else if (step.op === 'path') { path = path === '/a' ? '/b' : '/a'; hook.redraw(); }
      else if (open.length) await answer(step.at, step.ok);
      expect([hook.result.data, hook.result.failed]).toEqual([data, failed]);
    }
    void hook.result.reload(); await answer(open.length - 1, true);
    while (open.length) await answer(steps.length % open.length, false);
    expect(hook.result.data).toEqual({ n: issued });
    hook.unmount();
  }, { runs: 200 });
  expect(stale).toBeGreaterThan(100);
  expect(settled).toBeGreaterThan(100);
});

const WRITE_FAILS = ['拒绝', '400', '500'] as const;
const writeRead = (kind: (typeof WRITE_FAILS)[number], reads: (path: string) => unknown = () => ({})): Read =>
  (path, init) => (init?.method ?? 'GET') === 'GET' ? Promise.resolve(json(reads(path))) : READ_FAILS[kind]();
const said = (kind: string) => kind === '拒绝' ? expect.stringContaining('没有收到确认') as string : kind === '400' ? '不行' : '坏了';

it('设置、模型的每个写操作断线或被拒都回一句能显示的话', async () => {
  const brainData = { brains: [{ id: 'claude', models: [] }], order: [], chain: [], background: { consolidate: {}, notice: {} } };
  const ops: Record<string, (b: ReturnType<typeof useBrain>) => Promise<unknown>> = {
    refreshClaude: b => b.refreshClaude(), connect: b => b.connect('claude'), connectAll: b => b.connectAll(['claude']), disconnect: b => b.disconnect('claude'),
    新模型: b => b.saveModel(null, {} as never), 改模型: b => b.saveModel('claude', {} as never), removeModel: b => b.removeModel('claude'),
    saveIntent: b => b.saveIntent({} as never), removeIntent: b => b.removeIntent(), enable: b => b.enable('claude', true), rename: b => b.rename('claude', 'x'),
    modelPrefs: b => b.modelPrefs('claude', { off: [], starred: [], order: [] } as never), editAgent: b => b.editAgent('claude', {} as never),
    addAgent: async b => (await b.addAgent({} as never) as { error: string }).error, addRegistry: async b => (await b.addRegistry('x') as { error: string }).error,
    login: async b => (await b.login('claude', 'm')).error,
  };
  const optimistic: Record<string, (b: ReturnType<typeof useBrain>) => void> = {
    link: b => b.link('claude', 'x' as never), pick: b => b.pick('claude', {} as never), brainPick: b => b.brainPick('claude', {} as never),
    clearBrainPick: b => b.clearBrainPick('claude'), setChain: b => b.setChain(['claude']), consolidate: b => b.consolidate('claude'), notice: b => b.notice(null),
  };
  let cases = 0;
  for (const kind of WRITE_FAILS) {
    const read = writeRead(kind, path => path === '/api/brain' ? brainData : {});
    const settings = renderHook(() => useSettings(read, '/api/x', 0));
    for (const method of ['PUT', 'POST', 'DELETE'] as const) { expect(await settings.result.send('/api/x', method)).toEqual(said(kind)); cases++; }
    const brain = renderHook(() => useBrain(read));
    brain.result.refresh(); await turns();
    for (const [name, op] of Object.entries(ops)) {
      expect(await op(brain.result), `${name} ${kind}`).toEqual(name === 'login' && kind !== '拒绝' ? expect.any(String) : said(kind));
      cases++;
    }
    for (const [name, op] of Object.entries(optimistic)) {
      brain.result.clearError(); op(brain.result); await turns();
      expect(brain.result.error, `${name} ${kind}`).toEqual(said(kind));
      cases++;
    }
    expect(loose, kind).toEqual([]);
  }
  expect(cases).toBe(WRITE_FAILS.length * (3 + Object.keys(ops).length + Object.keys(optimistic).length));
});

it('权限卡的批和拒怎么失败，同一张都能再点', async () => {
  let cases = 0;
  for (const [kind, decision] of product(WRITE_FAILS, ['approve', 'always', 'reject'] as const)) {
    const read = vi.fn<Read>(writeRead(kind));
    const brain = renderHook(() => useBrain(read));
    const posts = () => read.mock.calls.filter(([p]) => p.includes('/permits/')).length;
    brain.result.decide(`card-${cases}`, decision); await turns();
    brain.result.decide(`card-${cases}`, decision); await turns();
    expect(posts(), `${kind} ${decision}`).toBe(2);
    cases++;
  }
  expect(cases).toBe(9);
  expect(loose).toEqual([]);
});

it('连接器的每个动作断线或被拒都有话可显示，转圈停下', async () => {
  const data = { servers: [{ name: 's', state: 'off' }], catalog: [{ id: 'c' }], modes: [] };
  const ops: Record<string, [string, (c: ReturnType<typeof useConnectors>) => Promise<unknown>]> = {
    connect: ['s', c => c.connect('s')], 目录里连: ['c', c => c.connect('c', { k: 'v' })], 搜索家: ['e', c => c.connect('e')], file: ['c', c => c.file('c', '{}')],
    cancel: ['c', c => c.cancel('c')], add: ['key', async c => (await c.add('key', { text: 'x' }) as { error: string }).error], pause: ['s', c => c.pause('s')],
    remove: ['s', c => c.remove('s')], 删搜索家: ['e', c => c.remove('e')], setMode: ['s', c => c.setMode('s', ['t'], 'ask' as never)],
  };
  let cases = 0;
  for (const kind of WRITE_FAILS) {
    const context = ctx(writeRead(kind, path => path.endsWith('/search') ? { providers: [{ id: 'e', state: 'available' }] } : data));
    const hook = renderHook(() => useConnectors(context));
    await turns();
    expect(hook.result.ready).toBe(true);
    for (const [name, [key, op]] of Object.entries(ops)) {
      expect(await op(hook.result), `${name} ${kind}`).toEqual(said(kind));
      await turns(1);
      expect(hook.result.busy(key), `${name} ${kind}`).toBe(false);
      cases++;
    }
  }
  expect(cases).toBe(30);
  expect(loose).toEqual([]);
});

it('开关、恢复、渠道按钮和自动保存断线或被拒后都能再点', async () => {
  const archive = { groups: [{ kind: 'file', label: '文件', items: [{ id: 'i', title: '稿子', note: null, archived_at: '2026-01-01T00:00:00Z' }] }] };
  const reads = (path: string) => path === '/api/archive' ? archive
    : path.endsWith('/browser') ? { state: 'on', sites: { default: 'allow', rules: [] }, modes: [], other: '', hint: '', window: { title: '窗', open: false, action: '打开窗口' }, chrome: { title: 'c', label: 'l', on: false } }
      : { state: 'on', line: '', apps: [], titles: { apps: '应用' }, permissions: [] };
  const buttons = [['archive', (p: Record<string, unknown>) => p['aria-label'] === '恢复 稿子'], ['desktop', (p: Record<string, unknown>) => p.id === 'browser-on'],
    ['desktop', (p: Record<string, unknown>) => p.id === 'chrome-on'], ['desktop', (p: Record<string, unknown>) => p['data-window'] === 'closed'],
    ['desktop', (p: Record<string, unknown>) => p.id === 'computer-on']] as const;
  let cases = 0;
  for (const kind of WRITE_FAILS) {
    for (const [id, match] of buttons) {
      const read = writeRead(kind, reads);
      const context = ctx(read);
      const page = mount(() => SECTIONS.find(s => s.id === id)?.render(context, nav), {});
      await turns(); await page.settle();
      const button = () => nodes(page.tree).find(e => e.type === 'button' && match(e.props));
      (button()?.props.onClick as () => void)();
      await turns(); await page.settle();
      expect(button()?.props.disabled, `${id} ${kind}`).toBe(false);
      expect(text(page.tree), `${id} ${kind}`).toContain(kind === '拒绝' ? '没有收到确认' : kind === '400' ? '不行' : '坏了');
      page.unmount(); cases++;
    }
    const channel = { id: 'telegram', label: 'TG', state: 'disconnected', owner: 'o' } as never;
    const read = writeRead(kind);
    expect(await channelAction(read, 'telegram', 'reconnect')).toBeNull();
    const merged: { state: string; error?: string }[] = [];
    await channelLogin(read, channel, v => { merged.push(v); });
    expect([merged.at(-1)?.state, typeof merged.at(-1)?.error]).toEqual(['disconnected', 'string']);
    const page = mount(ChannelDetail as never, { channel, read, merge() {}, onBack() {} } as never);
    const go = () => nodes(page.tree).filter(e => e.type === 'button' && String(e.props.className).includes('btn-primary'));
    (go()[0]?.props.onClick as () => void)();
    await turns(); await page.settle();
    expect(go().map(b => b.props.disabled)).toEqual([false]);
    page.unmount();
    let calls = 0;
    const save = async () => { calls++; const r = await read('/api/x', { method: 'PUT' }); return r.ok ? 'ok' as const : 'failed' as const; };
    const auto = renderHook(() => useAutosave(save));
    for (const version of ['一', '二']) { auto.result.retry(version); await turns(); expect(auto.result.status).toBe('failed'); }
    expect(calls).toBe(2);
    cases += 3;
  }
  expect(cases).toBe(WRITE_FAILS.length * (buttons.length + 3));
  expect(loose).toEqual([]);
});
