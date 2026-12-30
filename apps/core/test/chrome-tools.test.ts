import { afterEach, expect, it } from 'vitest';
import { chromeGuard } from '../src/agent/mcp-chrome.ts';
import type { ToolClient } from '../src/agent/mcp.ts';
import { withTabs } from '../src/chrome/tools.ts';
import { rules } from './browser-rig.ts';
import { startDesk } from './fakes/fake-chrome.ts';
import { present } from './helpers.ts';

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

type Result = { content: { type: string; text: string }[]; isError?: boolean; _meta?: { refused?: boolean } };
const ok = (text = '好了'): Result => ({ content: [{ type: 'text', text }] });
const CLOSED: Result = { isError: true, content: [{ type: 'text', text: 'Error: Target page, context or browser has been closed' }] };

async function setup() {
  const s = await startDesk(cleanups);
  s.chrome.seed('https://his.com/', { title: '他的页' });
  const calls: { name: string; args: unknown }[] = [];
  const script: (Result | (() => Promise<Result>))[] = [];
  const names = ['browser_navigate', 'browser_snapshot', 'browser_click', 'browser_tabs', 'browser_close', 'browser_evaluate'];
  const pages = {
    listTools: async () => ({ tools: names.map((name) => ({ name, inputSchema: { type: 'object' } })) }),
    callTool: async ({ name, arguments: args }: { name: string; arguments: unknown }) => {
      calls.push({ name, args });
      const next = script.shift() ?? ok();
      return typeof next === 'function' ? next() : next;
    },
    close: async () => undefined,
  } as unknown as ToolClient;
  const client = withTabs(pages, s.desk, () => rules([['bad.com', 'block']]));
  const call = async (name: string, args: Record<string, unknown> = {}, turn = 't1') =>
    await client.callTool({ name, arguments: args, _meta: { turn } }) as Result;
  const text = (r: Result) => r.content.map((c) => c.text).join('\n');
  return { ...s, client, calls, script, call, text };
}

it('工具清单：多四件认页开页的，没有 browser_tabs、browser_close', async () => {
  const s = await setup();
  const listed = (await s.client.listTools()).tools.map((t) => t.name);
  expect(listed).toEqual(['tabs', 'open_tab', 'use_tab', 'keep_tabs', 'browser_navigate', 'browser_snapshot', 'browser_click']);
});

it('open_tab 的说明里带着选路提示', async () => {
  const s = await setup();
  const { tools } = await s.client.listTools();
  expect(tools.find((t) => t.name === 'open_tab')?.description).toContain('官方命令行');
});

it('tabs：不许去的网站不列，但说有几页没列', async () => {
  const s = await setup();
  s.chrome.seed('https://bad.com/secret', { title: '不该看见' });
  s.chrome.seed('https://m.bad.com/', { title: '也不该' });
  const out = s.text(await s.call('tabs'));
  expect(out).toContain('"他的页" https://his.com/');
  expect(out).not.toContain('bad.com');
  expect(out).not.toContain('不该');
  expect(out).toContain('另有 2 页');
});

it('open_tab：开页后打开网址；线还没换好的 has been closed 会重试到成功', async () => {
  const s = await setup();
  s.script.push(CLOSED, CLOSED, ok('落地了'));
  const r = await s.call('open_tab', { url: 'https://a.com/', task: '查一下' });
  expect(r.isError).toBeUndefined();
  expect(s.text(r)).toContain('落地了');
  expect(s.text(r)).toContain('新开的标签页');
  expect(s.calls).toEqual(Array(3).fill({ name: 'browser_navigate', args: { url: 'https://a.com/' } }));
  expect(s.chrome.of('tabs.create')).toHaveLength(1);
});

it('use_tab：接手后读快照，同样会重试', async () => {
  const s = await setup();
  const id = s.chrome.seed('https://a.com/').id;
  await s.call('tabs');
  s.script.push(CLOSED, ok('快照'));
  const r = await s.call('use_tab', { tab: id, task: '查一下' });
  expect(s.text(r)).toContain(`接手了标签页 ${id}`);
  expect(s.calls.map((c) => c.name)).toEqual(['browser_snapshot', 'browser_snapshot']);
});

it('普通页面操作遇到 has been closed 不重试', async () => {
  const s = await setup();
  await s.call('open_tab', { url: 'https://a.com/', task: '查一下' });
  s.calls.length = 0;
  s.script.push(CLOSED);
  expect((await s.call('browser_click', { target: 'e1' })).isError).toBe(true);
  expect(s.calls).toHaveLength(1);
});

it('点开了新页：结果里说出编号', async () => {
  const s = await setup();
  await s.call('open_tab', { url: 'https://a.com/', task: '查一下' });
  const [page] = [...s.chrome.attached];
  let popup = 0;
  s.script.push(async () => { popup = s.chrome.popup(present(page), 'https://b.com/').id; await s.chrome.flush(); return ok(); });
  expect(s.text(await s.call('browser_click', { target: 'e1' }))).toContain(`点开了新标签页 ${popup}`);
});

it('keep_tabs：留自己开的；主人的页说明本来就不会关', async () => {
  const s = await setup();
  const his = present([...s.chrome.tabs.keys()][0]);
  await s.call('open_tab', { url: 'https://a.com/', task: '查一下' });
  const [mine] = [...s.chrome.attached];
  expect(s.text(await s.call('keep_tabs', { tabs: [present(mine)] }))).toContain(`会留着：${mine}`);
  expect(s.text(await s.call('keep_tabs', { tabs: [his] }))).toContain('本来就不会关');
});

it('自己的拒绝：isError 带 _meta.refused，页面那头没被调', async () => {
  const s = await setup();
  const none = await s.call('browser_click', { target: 'e1' });
  expect(none).toMatchObject({ isError: true, _meta: { refused: true } });
  expect(s.text(none)).toContain('还没接着哪一页');
  expect(await s.call('open_tab', { url: 'https://a.com/' })).toMatchObject({ isError: true, _meta: { refused: true } });
  expect(s.calls).toEqual([]);
  await s.call('open_tab', { url: 'https://a.com/', task: '比机票' });
  const busy = await s.call('open_tab', { url: 'https://a.com/', task: '别的' }, 't2');
  expect(busy).toMatchObject({ isError: true, _meta: { refused: true } });
  expect(s.text(busy)).toContain('比机票');
});

const listed: Record<number, string> = { 1: 'https://bad.com/', 2: 'https://ask.com/', 3: 'https://ok.com/' };
const guard = chromeGuard(() => rules([['bad.com', 'block'], ['ask.com', 'ask']]), { urlOf: (id) => listed[id] });
const blocked = { block: expect.stringContaining('bad.com') };
const asks = { ask: expect.stringContaining('ask.com') };

it('闸门：没列过的编号拦下；use_tab、open_tab、当前页各按网站的档', () => {
  expect(guard('use_tab', { tab: 9 }, undefined, undefined)).toMatchObject({ block: expect.stringContaining('没有这个编号') });
  expect(guard('use_tab', { tab: 1 }, 'https://ok.com/', undefined)).toMatchObject(blocked);
  expect(guard('use_tab', { tab: 2 }, undefined, undefined)).toMatchObject(asks);
  expect(guard('use_tab', { tab: 3 }, 'https://bad.com/', undefined)).toEqual({ key: 'ok.com', host: 'ok.com' });
  for (const tool of ['open_tab', 'browser_navigate']) {
    expect(guard(tool, { url: listed[1] }, undefined, undefined)).toMatchObject(blocked);
    expect(guard(tool, { url: listed[2] }, undefined, undefined)).toMatchObject(asks);
    expect(guard(tool, { url: listed[3] }, 'https://bad.com/', undefined)).toEqual({ key: 'ok.com', host: 'ok.com' });
  }
  expect(guard('browser_click', { target: 'e1' }, listed[1], undefined)).toMatchObject(blocked);
  expect(guard('browser_click', { target: 'e1' }, listed[2], undefined)).toMatchObject(asks);
  expect(guard('browser_click', { target: 'e1' }, listed[3], undefined)).toEqual({ key: 'ok.com', host: 'ok.com' });
});

it('闸门：tabs、keep_tabs 不问；空白页、还没接页不问', () => {
  expect(guard('tabs', {}, listed[1], undefined)).toBeNull();
  expect(guard('keep_tabs', { tabs: [1] }, listed[2], undefined)).toBeNull();
  expect(guard('browser_snapshot', {}, 'about:blank', undefined)).toBeNull();
  expect(guard('open_tab', { url: 'about:blank' }, listed[1], undefined)).toBeNull();
  expect(guard('browser_snapshot', {}, undefined, undefined)).toBeNull();
});
