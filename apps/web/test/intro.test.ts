import { beforeEach, expect, it, vi } from 'vitest';
import type { IntroItemView, IntroResponse, IntroRunView, IntroSourceView } from '@yuan/shared';

vi.mock('react', async importOriginal => {
  const hooks = await import('./intro-hooks.ts');
  return { ...await importOriginal<typeof import('react')>(), useState: hooks.fakeUseState, useEffect: hooks.fakeUseEffect };
});
vi.mock('../src/icon.tsx', () => ({ Icon: () => null }));
vi.mock('../src/provider-icon.tsx', () => ({ ProviderIcon: () => null }));
// 字点上去怎么改（回车、失焦、Esc）是 InlineEdit 自己的事，e2e 里走真的；这里只看 IntroGroup 收到 onSave 之后做什么。
vi.mock('../src/settings/parts.tsx', async importOriginal => {
  const { createElement } = await import('react');
  return { ...await importOriginal<typeof import('../src/settings/parts.tsx')>(),
    InlineEdit: (p: { value: string; label: string; onSave: (t: string) => void }) => createElement('textarea', { 'data-edit': p.label, value: p.value, onSave: p.onSave }) };
});

const { IntroGroup } = await import('../src/intro.tsx');
const { mount, nodes, text, click } = await import('./intro-harness.ts');
const must = <T>(v: T | undefined): T => { if (v === undefined) throw new Error('没有这个元素'); return v; };

const GROUPS: IntroResponse['groups'] = [
  { kind: 'who', title: '他是谁' }, { kind: 'doing', title: '在做的事' }, { kind: 'how', title: '怎么要求干活' }, { kind: 'people', title: '来往的人' },
];
const claude: IntroSourceView = { source: 'claude', label: 'Claude Code', detail: '1 段对话 · 10 月至今' };
const codex: IntroSourceView = { source: 'codex', label: 'Codex', detail: '3 段对话 · 11 月至今' };
const mail: IntroSourceView = { source: 'mail', label: '邮箱', detail: '读已发的和回过的信', connected: false, server: 'gmail' };
const run = (over: Partial<IntroRunView> = {}): IntroRunView => ({ id: 'r1', status: 'running', ticket_id: 'T-1', parts: { total: 5, read: 2 }, started_at: '2026-12-05T00:00:00Z', finished_at: null, ...over });
const item = (id: string, kind: IntroItemView['kind'], over: Partial<IntroItemView> = {}): IntroItemView => ({
  id, kind, text: `条目${id}`, refs: [{ source: 'claude', where: '/Users/x/code/demo', at: '2025-10-03T12:00:00Z', quote: `他：原话${id}` }], ...over });
const body = (over: Partial<IntroResponse> = {}): IntroResponse => ({ sources: [claude], run: null, items: [], groups: GROUPS, ...over });

type Call = { path: string; method: string; body?: unknown };
let data: IntroResponse;
let calls: Call[];
let reply: (call: Call) => Response | Promise<Response> | undefined;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const read = vi.fn(async (path: string, init?: RequestInit) => {
  const call: Call = { path, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(init.body as string) : undefined };
  calls.push(call);
  return (await reply(call)) ?? (call.method === 'GET' ? json(data) : json({ ok: true }));
});
const writes = () => calls.filter(c => c.method !== 'GET');
const gets = () => calls.filter(c => c.method === 'GET' && c.path === '/api/intro').length;

beforeEach(() => { data = body(); calls = []; reply = () => undefined; read.mockClear(); });

async function open(over: Partial<IntroResponse> = {}, handlers: { onTask?: (t: string) => void; onConnect?: (s: string) => void } = {}) {
  data = body(over);
  const onTask = handlers.onTask ?? vi.fn(); const onConnect = handlers.onConnect ?? vi.fn();
  const m = mount(IntroGroup as never, { read, stamp: 's1', onTask, onConnect } as never);
  await m.settle();
  const all = () => nodes(m.tree);
  return {
    m, onTask, onConnect, all,
    section: () => all().find(e => e.type === 'section'),
    sourceRow: (s: string) => all().find(e => e.props['data-intro-source'] === s),
    toggle: (label: string) => all().find(e => e.props.role === 'switch' && e.props['aria-label'] === label),
    buttonByText: (t: string) => all().find(e => e.type === 'button' && text(e) === t),
    row: (id: string) => all().find(e => e.props['data-intro-item'] === id),
    rows: () => all().filter(e => e.props['data-intro-item'] !== undefined).map(e => e.props['data-intro-item'] as string),
    runRow: () => all().find(e => e.props['data-intro-run'] !== undefined),
    alert: () => all().find(e => e.props.role === 'alert'),
    edit: (id: string) => must(nodes(must(all().find(e => e.props['data-intro-item'] === id))).find(e => e.type === 'textarea')),
  };
}

it('没读过：每个来源一行，显示 label 和 detail，开关默认开', async () => {
  const v = await open({ sources: [claude, codex] });
  expect(text(v.sourceRow('claude'))).toContain('Claude Code');
  expect(text(v.sourceRow('claude'))).toContain('1 段对话 · 10 月至今');
  expect(text(v.sourceRow('codex'))).toContain('3 段对话 · 11 月至今');
  expect(v.toggle('Claude Code')?.props['aria-checked']).toBe(true);
  expect(v.toggle('Codex')?.props['aria-checked']).toBe(true);
  expect(v.buttonByText('开始')).toBeDefined();
  expect(v.runRow()).toBeUndefined();
});

it('全部关掉后「开始」不画；点了开关再开又回来', async () => {
  const v = await open({ sources: [claude, codex] });
  click(v.toggle('Claude Code')); click(v.toggle('Codex')); await v.m.settle();
  expect(v.toggle('Claude Code')?.props['aria-checked']).toBe(false);
  expect(v.buttonByText('开始')).toBeUndefined();
  click(v.toggle('Codex')); await v.m.settle();
  expect(v.buttonByText('开始')).toBeDefined();
});

it('点「开始」发出的 sources 只含开着的，且不含没连的邮箱', async () => {
  const v = await open({ sources: [claude, codex, mail] });
  click(v.toggle('Codex')); await v.m.settle();
  click(v.buttonByText('开始')); await v.m.settle();
  expect(writes()).toEqual([{ path: '/api/intro/run', method: 'POST', body: { sources: ['claude'] } }]);
});

it('点「开始」之后重新取一次 /api/intro，出现在读那一行', async () => {
  const v = await open({ sources: [claude] });
  const before = gets();
  reply = c => c.path === '/api/intro/run' ? (data = body({ sources: [claude], run: run() }), json({ run: run() })) : undefined;
  click(v.buttonByText('开始')); await v.m.settle();
  expect(gets()).toBe(before + 1);
  expect(text(v.runRow())).toContain('读取中');
  expect(v.buttonByText('开始')).toBeUndefined();
});

it('邮箱没连：那一行是「连接」不是开关，点了调 onConnect(server)；没连的不进 sources', async () => {
  const v = await open({ sources: [claude, mail] });
  expect(v.toggle('邮箱')).toBeUndefined();
  const connect = nodes(v.sourceRow('mail')).find(e => e.type === 'button' && text(e) === '连接');
  click(connect);
  expect(v.onConnect).toHaveBeenCalledExactlyOnceWith('gmail');
});

it('邮箱没连又没给 server：不画「连接」按钮，也不画开关', async () => {
  const v = await open({ sources: [claude, { ...mail, server: undefined }] });
  expect(nodes(v.sourceRow('mail')).filter(e => e.type === 'button')).toHaveLength(0);
});

it('在读：一行「在读」加「已读 / 共几份」，整行能点进那张票，没有停或续的按钮', async () => {
  const v = await open({ sources: [claude], run: run({ parts: { total: 5, read: 2 } }) });
  const row = must(v.runRow());
  expect(row.type).toBe('button');
  expect(text(row)).toContain('读取中');
  expect(text(row)).toContain('2 / 5');
  click(row);
  expect(v.onTask).toHaveBeenCalledExactlyOnceWith('T-1');
  // 只有这一行：没有来源行、开始、停、续。
  expect(v.sourceRow('claude')).toBeUndefined();
  expect(v.all().filter(e => e.type === 'button').map(text)).toEqual(['读取中2 / 5']);
});

it('在读但还没有票：一行不能点', async () => {
  const v = await open({ run: run({ ticket_id: null, parts: { total: 0, read: 0 } }) });
  expect(v.runRow()?.type).toBe('div');
  expect(text(v.runRow())).toBe('读取中');
});

it('读取未完成：一行「读取未完成」，有票能点进去，下面照样是来源那几行和「开始」', async () => {
  const v = await open({ sources: [claude, codex], run: run({ status: 'failed', finished_at: '2026-12-05T01:00:00Z' }) });
  expect(text(v.runRow())).toContain('读取未完成');
  click(v.runRow());
  expect(v.onTask).toHaveBeenCalledExactlyOnceWith('T-1');
  expect(v.sourceRow('claude')).toBeDefined();
  expect(v.sourceRow('codex')).toBeDefined();
  expect(v.buttonByText('开始')).toBeDefined();
});

it('读完有条目：按 groups 的次序分小组，没有条目的小组不画', async () => {
  const items = [item('p1', 'people'), item('h1', 'how'), item('w1', 'who'), item('h2', 'how')];
  const v = await open({ run: run({ status: 'done' }), items });
  const groups = v.all().filter(e => e.props.role === 'group').map(e => e.props['aria-label']);
  expect(groups).toEqual(['他是谁', '怎么要求干活', '来往的人']);
  expect(v.rows()).toEqual(['w1', 'h1', 'h2', 'p1']);
  expect(text(v.section()).includes('在做的事')).toBe(false);
  // 读完了：没有「在读」行，也没有来源和「开始」，标题带条数和「重读」。
  expect(v.runRow()).toBeUndefined();
  expect(v.buttonByText('开始')).toBeUndefined();
  expect(text(v.all().find(e => e.props.className === 'intro-bar'))).toBe('4 条待确认重新读取');
});

it('行尾是最近一处出处的日期：往年写全，今年写几月几日', async () => {
  const thisYear = new Date().getFullYear();
  const recent = new Date(thisYear, 2, 5, 12).toISOString();
  const refs = [
    { source: 'claude' as const, where: '/a', at: '2025-01-02T12:00:00Z', quote: '旧' },
    { source: 'codex' as const, where: '/b', at: recent, quote: '新' },
  ];
  const v = await open({ sources: [claude, codex], items: [item('a', 'who', { refs }), item('b', 'who')] });
  const tail = (id: string) => text(nodes(v.row(id)).find(e => e.props.className === 'intro-ref'));
  expect(tail('a')).toBe('3月5日');
  expect(tail('b')).toBe('2025-10-03');
  expect(nodes(v.row('a')).find(e => e.props.className === 'intro-ref')?.props['aria-label']).toBe('Codex 3月5日');
});

it('点行尾展开每处出处的原话、目录、日期，再点收起', async () => {
  const refs = [
    { source: 'claude' as const, where: '/Users/x/code/demo', at: '2025-10-03T12:00:00Z', quote: 'AI：要不要先测？ / 他：先测' },
    { source: 'codex' as const, where: '/Users/x/code/other', at: '2025-11-20T12:00:00Z', quote: '他：别用 any' },
  ];
  const v = await open({ sources: [claude, codex], items: [item('a', 'how', { refs })] });
  const fold = () => must(nodes(v.row('a')).find(e => e.props.className === 'fold'));
  const toggle = () => must(nodes(v.row('a')).find(e => e.props.className === 'intro-ref'));
  expect(fold().props.inert).toBe(true);
  expect(toggle().props['aria-expanded']).toBe(false);
  click(toggle()); await v.m.settle();
  expect(toggle().props['aria-expanded']).toBe(true);
  expect(fold().props.inert).toBe(false);
  const shown = text(fold());
  for (const s of ['AI：要不要先测？ / 他：先测', '/Users/x/code/demo', '2025-10-03', '他：别用 any', '/Users/x/code/other', '2025-11-20']) expect(shown).toContain(s);
  click(toggle()); await v.m.settle();
  expect(toggle().props['aria-expanded']).toBe(false);
});

const judgeButton = (v: Awaited<ReturnType<typeof open>>, id: string, label: '正确' | '有误') =>
  nodes(v.row(id)).find(e => e.type === 'button' && text(e) === label);

it('点「对」：那一行当场消失（请求还没回），发 confirm 请求', async () => {
  let release!: () => void;
  reply = c => c.path.endsWith('/confirm') ? new Promise<Response>(r => { release = () => r(json({ ok: true })); }) : undefined;
  const v = await open({ items: [item('a', 'who'), item('b', 'who')] });
  click(judgeButton(v, 'a', '正确')); await v.m.settle();
  expect(v.rows()).toEqual(['b']);
  expect(writes()).toEqual([{ path: '/api/intro/items/a/confirm', method: 'POST', body: {} }]);
  release(); await v.m.settle();
  expect(v.rows()).toEqual(['b']);
  expect(v.alert()).toBeUndefined();
});

it('点「不对」：消失，发 strike 请求', async () => {
  const v = await open({ items: [item('a', 'who'), item('b', 'who')] });
  click(judgeButton(v, 'b', '有误')); await v.m.settle();
  expect(v.rows()).toEqual(['a']);
  expect(writes()).toEqual([{ path: '/api/intro/items/b/strike', method: 'POST', body: {} }]);
});

it('「对」失败：放回原位，并显示 core 给的错误', async () => {
  reply = c => c.path.endsWith('/confirm') ? json({ error: '写不进档案' }, 500) : undefined;
  const v = await open({ items: [item('a', 'who'), item('b', 'who'), item('c', 'who')] });
  click(judgeButton(v, 'b', '正确')); await v.m.settle();
  expect(v.rows()).toEqual(['a', 'b', 'c']);
  expect(text(v.alert())).toBe('写不进档案');
});

it('「不对」失败：放回原位，只有 code 时显示 code', async () => {
  reply = c => c.path.endsWith('/strike') ? json({ code: 'conflict' }, 409) : undefined;
  const v = await open({ items: [item('a', 'who'), item('b', 'who')] });
  click(judgeButton(v, 'a', '有误')); await v.m.settle();
  expect(v.rows()).toEqual(['a', 'b']);
  expect(text(v.alert())).toBe('conflict');
});

it('改字：onSave 带新字发 PUT，行上先换成新字', async () => {
  const v = await open({ items: [item('a', 'who')] });
  (v.edit('a').props.onSave as (t: string) => void)('新的字'); await v.m.settle();
  expect(writes()).toEqual([{ path: '/api/intro/items/a', method: 'PUT', body: { text: '新的字' } }]);
  expect(v.edit('a').props.value).toBe('新的字');
  expect(v.alert()).toBeUndefined();
});

it('改字时 PUT 失败：回到原字并显示错误', async () => {
  reply = c => c.method === 'PUT' ? json({ error: '改不了' }, 500) : undefined;
  const v = await open({ items: [item('a', 'who', { text: '原字' })] });
  (v.edit('a').props.onSave as (t: string) => void)('新的字'); await v.m.settle();
  expect(v.edit('a').props.value).toBe('原字');
  expect(text(v.alert())).toBe('改不了');
});

it('改成空字：不发请求，字不变', async () => {
  const v = await open({ items: [item('a', 'who', { text: '原字' })] });
  (v.edit('a').props.onSave as (t: string) => void)(''); await v.m.settle();
  expect(writes()).toEqual([]);
  expect(v.edit('a').props.value).toBe('原字');
});

it('点「重新读取」：上面出来源和「开始」，条目照列在下面；点「取消」收起', async () => {
  const v = await open({ sources: [claude, codex], run: run({ status: 'done' }), items: [item('a', 'who'), item('b', 'how')] });
  expect(v.sourceRow('claude')).toBeUndefined();
  click(v.buttonByText('重新读取')); await v.m.settle();
  expect(v.sourceRow('claude')).toBeDefined();
  expect(v.sourceRow('codex')).toBeDefined();
  expect(v.buttonByText('开始')).toBeDefined();
  expect(v.rows()).toEqual(['a', 'b']);
  expect(v.buttonByText('重新读取')).toBeUndefined();
  click(v.buttonByText('取消')); await v.m.settle();
  expect(v.sourceRow('claude')).toBeUndefined();
  expect(v.buttonByText('开始')).toBeUndefined();
  expect(v.rows()).toEqual(['a', 'b']);
  expect(v.buttonByText('重新读取')).toBeDefined();
});

it('重新读取时点「开始」：发请求，选来源那块收起', async () => {
  const v = await open({ sources: [claude], run: run({ status: 'done' }), items: [item('a', 'who')] });
  click(v.buttonByText('重新读取')); await v.m.settle();
  reply = c => c.path === '/api/intro/run' ? (data = body({ sources: [claude], run: run(), items: [item('a', 'who')] }), json({ run: run() })) : undefined;
  click(v.buttonByText('开始')); await v.m.settle();
  expect(writes()).toEqual([{ path: '/api/intro/run', method: 'POST', body: { sources: ['claude'] } }]);
  expect(text(v.runRow())).toContain('读取中');
  expect(v.buttonByText('取消')).toBeUndefined();
});

it('本机一个来源都没有、也没读过：整组不画', async () => {
  const v = await open({ sources: [], run: null, items: [] });
  expect(v.m.tree).toBeNull();
});

it('本机没来源但读出过条目：照列条目', async () => {
  const v = await open({ sources: [], run: run({ status: 'done' }), items: [item('a', 'who')] });
  expect(v.rows()).toEqual(['a']);
});

it('POST /api/intro/run 回 409：当成已经在读，重新取一次，不报错', async () => {
  const v = await open({ sources: [claude] });
  const before = gets();
  reply = c => c.path === '/api/intro/run' ? (data = body({ sources: [claude], run: run() }), json({ code: 'running' }, 409)) : undefined;
  click(v.buttonByText('开始')); await v.m.settle();
  expect(v.alert()).toBeUndefined();
  expect(gets()).toBe(before + 1);
  expect(text(v.runRow())).toContain('读取中');
});

it('POST /api/intro/run 其他失败：显示 core 的话，来源还在', async () => {
  const v = await open({ sources: [claude] });
  reply = c => c.path === '/api/intro/run' ? json({ error: '派不出工人' }, 500) : undefined;
  click(v.buttonByText('开始')); await v.m.settle();
  expect(text(v.alert())).toBe('派不出工人');
  expect(v.sourceRow('claude')).toBeDefined();
});

it('stamp 变了重新取 /api/intro（流里的 intro.updated 就是这样传下来的）', async () => {
  const v = await open({ sources: [claude] });
  expect(gets()).toBe(1);
  data = body({ sources: [claude], run: run() });
  v.m.setProps({ stamp: 's2' } as never); await v.m.settle();
  expect(gets()).toBe(2);
  expect(text(v.runRow())).toContain('读取中');
});

it('取回失败：什么都不画', async () => {
  reply = c => c.method === 'GET' ? json({}, 500) : undefined;
  const m = mount(IntroGroup as never, { read, stamp: 's1', onTask: vi.fn(), onConnect: vi.fn() } as never);
  await m.settle();
  expect(m.tree).toBeNull();
});
