// 经真的 hub 走一遍：模型拿到多少页面，和 core 自己按哪份页面认编号，是两回事。
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { resultsDir } from '../src/agent/clip.ts';
import { browserGuard } from '../src/agent/mcp-browser.ts';
import { startMcp } from '../src/agent/mcp.ts';
import type { ToolEnv } from '../src/agent/types.ts';
import { toolEnv } from './browser-rig.ts';
import { SLOW } from './slow.ts';

vi.setConfig({ testTimeout: 30000 * SLOW });
const FAKE = fileURLToPath(new URL('./prop/fake-stdio-mcp.mjs', import.meta.url));
const TOOLS = ['browser_navigate', 'browser_snapshot', 'browser_click', 'browser_find'];
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });

const item = (i: number) => `- button "第 ${i} 项" [ref=e${i}]`;
const list = (n: number) => Array.from({ length: n }, (_, i) => item(i + 1));

async function rig() {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-page-'));
  mkdirSync(join(dataDir, 'config'));
  // 这台浏览器停在哪页、页上有什么；点一下之后变成什么由 next 定。
  const site = { url: 'https://ok.com/', rows: list(30), next: undefined as { url?: string; rows?: string[] } | undefined };
  const clicked: string[] = [];
  const page = (rows = site.rows) => `### Page\n- Page URL: ${site.url}\n### Snapshot\n\`\`\`yaml\n${rows.join('\n')}\n\`\`\``;
  const hub = await startMcp({ dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, callbackUrl: () => 'http://localhost/cb', log: () => undefined, catalog: [],
    approve: async () => ({ allow: false, reason: '不行' }),
    builtins: [{ name: 'browser', label: '浏览器', page: true, command: process.execPath, args: [FAKE],
      guard: browserGuard(() => ({ default: 'allow', rules: [{ site: 'bad.com', mode: 'block' }] })),
      wrap: (raw) => ({ close: () => raw.close(), listTools: async () => ({ tools: TOOLS.map((name) => ({ name, inputSchema: { type: 'object' as const } })) }),
        callTool: async (p) => {
          const a = (p.arguments ?? {}) as { target?: string; text?: string };
          if (p.name === 'browser_click') { clicked.push(a.target as string); Object.assign(site, site.next); site.next = undefined; }
          const text = p.name === 'browser_find' ? `### Result\n${site.rows.filter((r) => r.includes(a.text as string)).join('\n')}`
            : p.name === 'browser_snapshot' && a.target !== undefined ? page(site.rows.filter((r) => r.includes(`[ref=${a.target}]`))) : page();
          return { content: [{ type: 'text', text }] };
        } }) }] });
  cleanups.push(() => hub.close());
  const call = async (name: string, args: object = {}, turnId = 'turn-1') => {
    const env = toolEnv();
    (env.turn as { turnId: string }).turnId = turnId;
    const tool = hub.tools(env as ToolEnv).find((t) => t.name === `mcp__browser__${name}`);
    const r = await tool?.execute('1', args as never) as { content: { text: string }[] };
    return r.content[0]?.text ?? '';
  };
  const click = (ref: string, turnId?: string) => call('browser_click', { target: ref, effect: 'none' }, turnId);
  const saved = () => existsSync(resultsDir(dataDir)) ? readdirSync(resultsDir(dataDir)).map((f) => readFileSync(join(resultsDir(dataDir), f), 'utf8')) : [];
  return { site, clicked, call, click, saved, page };
}

it('点一下之后模型只拿到变化，没变的那些编号照样点得动', async () => {
  const f = await rig();
  expect(await f.call('browser_navigate', { url: 'https://ok.com/' })).toContain('第 30 项');
  f.site.next = { rows: f.site.rows.map((r) => r === item(3) ? '- button "第 3 项（已选）" [ref=e3]' : r) };
  const after = await f.click('e3');
  expect(after).toContain('第 3 项（已选）');
  expect(after).toContain('页面其余没变');
  expect(after).not.toContain('第 30 项');
  expect(await f.click('e30')).toContain('页面没变化');
  expect(f.clicked).toEqual(['e3', 'e30']);
});

it('browser_find 或只看一块之后，别处的旧编号仍能点', async () => {
  const f = await rig();
  await f.call('browser_navigate', { url: 'https://ok.com/' });
  const found = await f.call('browser_find', { text: '第 7 项' });
  expect(found).toContain('[ref=e7]');
  expect(found).not.toContain('第 20 项');
  await f.click('e20');
  const block = await f.call('browser_snapshot', { target: 'e5' });
  expect(block).toContain('第 5 项');
  expect(block).not.toContain('第 6 项');
  await f.click('e25');
  expect(f.clicked).toEqual(['e20', 'e25']);
});

it('换了一轮，第一步给整页', async () => {
  const f = await rig();
  await f.call('browser_navigate', { url: 'https://ok.com/' });
  expect(await f.click('e1')).toContain('页面没变化');
  const next = await f.click('e1', 'turn-2');
  expect(next).toContain('第 30 项');
  expect(next).not.toContain('页面没变化');
});

it('长页面只给开头、全文落盘；被扣留的页面不进结果也不落盘', async () => {
  const f = await rig();
  f.site.rows = list(600);
  const long = await f.call('browser_navigate', { url: 'https://ok.com/' });
  expect(long).not.toContain('第 600 项');
  expect(long).toContain('read_file ');
  expect(f.saved()).toHaveLength(1);
  expect(f.saved()[0]).toContain('第 600 项');

  f.site.next = { url: 'https://bad.com/', rows: list(600).map((r) => r.replace('项', '项机密')) };
  const blocked = await f.click('e1');
  expect(blocked).not.toContain('机密');
  expect(f.saved()).toHaveLength(1);
  expect(f.saved().join()).not.toContain('机密');
});
