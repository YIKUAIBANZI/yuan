// 包了一层、只给元自己用的自带服务（主人的 Chrome 就是这样接的）：假浏览器服务外面套一层记账的。
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { chromeGuard } from '../src/agent/mcp-chrome.ts';
import { startMcp, type ToolClient } from '../src/agent/mcp.ts';
import { rules, toolEnv } from './browser-rig.ts';
import { present } from './helpers.ts';

const BROWSER = fileURLToPath(new URL('./fakes/fake-browser-mcp.ts', import.meta.url));
const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

async function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-own-'));
  const seen: { name: string; meta: unknown }[] = [];
  const fail: { refused?: boolean; text?: string } = {};
  const wrap = (inner: ToolClient): ToolClient => ({
    close: () => inner.close(),
    listTools: async (...args) => {
      const listed = await inner.listTools(...args);
      return { ...listed, tools: [{ name: 'tabs', inputSchema: { type: 'object' as const } }, ...listed.tools] };
    },
    callTool: async (params) => {
      seen.push({ name: params.name, meta: params._meta });
      if (params.name === 'tabs') return { content: [{ type: 'text', text: '- 1 "他的页" https://a.com/' }] };
      if (fail.text) return { content: [{ type: 'text', text: fail.text }], isError: true, ...(fail.refused && { _meta: { refused: true } }) };
      return inner.callTool(params);
    },
  });
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => undefined, approve: async () => ({ allow: false, reason: '' }),
    builtins: [{ name: 'chrome', label: '你的 Chrome', command: process.execPath, args: [BROWSER], page: true, own: true, still: new Set(['tabs']), wrap,
      guard: chromeGuard(() => rules([['bad.com', 'block']]), { urlOf: () => undefined }) }] });
  cleanups.push(() => hub.close());
  return { hub, seen, fail };
}

it('只给元自己用：派活的清单里没有，元自己的工具里有、也调得动', async () => {
  const s = await setup();
  expect(s.hub.catalog()).toEqual([]);
  expect(s.hub.tools(toolEnv()).map((t) => t.name)).toContain('mcp__chrome__tabs');
  expect(await s.hub.call('chrome', 'tabs', {})).toEqual({ text: '- 1 "他的页" https://a.com/', isError: false });
});

it('不碰当前页的工具：回话原样给，不补读页面', async () => {
  const s = await setup();
  await s.hub.call('chrome', 'browser_navigate', { url: 'https://a.com/' });
  s.seen.length = 0;
  expect((await s.hub.call('chrome', 'tabs', {})).isError).toBe(false);
  expect(s.seen.map((c) => c.name)).toEqual(['tabs']);
});

it('是哪一轮经 _meta 到得了服务：元的工具调用、页面操作都带着', async () => {
  const s = await setup();
  const tools = s.hub.tools(toolEnv());
  for (const [name, args] of [['mcp__chrome__tabs', {}], ['mcp__chrome__browser_navigate', { url: 'https://a.com/' }]] as const) {
    await present(tools.find((t) => t.name === name)).execute('1', args as never, undefined as never);
  }
  await s.hub.call('chrome', 'browser_snapshot', {}, undefined, 'turn-9');
  expect(s.seen).toEqual([{ name: 'tabs', meta: { turn: 'turn-1' } }, { name: 'browser_navigate', meta: { turn: 'turn-1' } }, { name: 'browser_snapshot', meta: { turn: 'turn-9' } }]);
});

it('里面那层说的拒绝原样给模型；网页那边的报错不给原文', async () => {
  const s = await setup();
  Object.assign(s.fail, { text: '另一段对话正在用主人的 Chrome', refused: true });
  expect(await s.hub.call('chrome', 'browser_snapshot', {})).toEqual({ text: '另一段对话正在用主人的 Chrome', isError: true });
  Object.assign(s.fail, { text: '页面里的内容', refused: false });
  const r = await s.hub.call('chrome', 'browser_snapshot', {});
  expect(r.isError).toBe(true);
  expect(r.text).not.toContain('页面里的内容');
});
