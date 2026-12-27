// 浏览器、电脑操控是元和每个专岗都有的手，同一时间只给一件活用。
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import Database from 'better-sqlite3';
import { dump } from 'js-yaml';
import { afterEach, expect, it, vi } from 'vitest';
import { browserGuard } from '../src/agent/mcp-browser.ts';
import type { Builtin } from '../src/agent/mcp.ts';
import type { ToolEnv } from '../src/agent/types.ts';
import { Ledger } from '../src/ledger/db.ts';
import { WorkerTools, externalToolExecutor } from '../src/workers/worker-tools.ts';
import { boot, botReqs, call, isMain, make, replied, route, toolsOf, type Rig } from './bots-assign-rig.ts';
import { browserRig, rules, toolEnv } from './browser-rig.ts';
import { waitFor } from './helpers.ts';

const fake = (name: string) => fileURLToPath(new URL(`./fakes/${name}.ts`, import.meta.url));
const BRIDGE = fileURLToPath(new URL('../src/agent/brain/mcp-bridge.mjs', import.meta.url));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { vi.useRealTimers(); for (const c of cleanups.splice(0).reverse()) await c(); });

const browser: Builtin = { name: 'browser', label: '浏览器', page: true, solo: true, command: process.execPath, args: [fake('fake-browser-mcp')], guard: browserGuard(() => rules([])) };

async function core() {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-hands-'));
  mkdirSync(join(dir, 'config'));
  writeFileSync(join(dir, 'config/mcp.yaml'), dump({ servers: { mail: { command: process.execPath, args: [fake('fake-mcp-server')] } } }));
  const r = await boot({ dir, builtins: () => [browser] });
  await waitFor(async () => ((await r.json('/api/settings/mcp')).body as { servers: { state: string }[] }).servers.filter((s) => s.state === 'on').length === 1, 15000);
  return r;
}
const mcpOf = (body: string) => [...new Set(toolsOf(body).filter((t) => t.startsWith('mcp__')).map((t) => t.split('__')[1]))].sort();
const mainLast = (r: Rig) => r.fake.requests.filter((q) => isMain(q.body)).at(-1)?.body ?? '';

it('专岗认领了 mail：元只少 mail，浏览器元和每个专岗都有；浏览器认领不了', async () => {
  const r = await core(); const R = route(r);
  const a = await make(r, '记账'); const b = await make(r, '调研');
  expect((await r.json(`/api/bots/${a.id}`, 'PATCH', { mcp: ['mail'] })).status).toBe(200);
  expect((await r.json(`/api/bots/${a.id}`, 'PATCH', { mcp: ['browser'] })).status).toBe(400);

  R.bot('记账').push({ text: '甲在' }); await r.say('在吗', a.conv); await replied(r, '甲在', a.conv);
  expect(mcpOf(botReqs(r, '记账').at(-1)?.body ?? '')).toEqual(['browser', 'mail']);
  R.bot('调研').push({ text: '乙在' }); await r.say('在吗', b.conv); await replied(r, '乙在', b.conv);
  expect(mcpOf(botReqs(r, '调研').at(-1)?.body ?? '')).toEqual(['browser']);
  R.main.push({ text: '元在' }); await r.say('在吗'); await replied(r, '元在');
  expect(mcpOf(mainLast(r))).toEqual(['browser']);
}, 30000);

it('一轮说完话浏览器就放开：另一条对话接着用不会被拒', async () => {
  const r = await core(); const R = route(r); const b = await make(r, '记账');
  R.main.push(call('mcp__browser__browser_navigate', { url: 'http://x/' }), { text: '看过了' });
  await r.say('看一眼网页'); await replied(r, '看过了');
  await waitFor(async () => ((await r.json('/api/agent/status')).body as { state: string }).state === 'idle', 15000);
  R.bot('记账').push(call('mcp__browser__browser_snapshot', {}), { text: '也看过了' });
  await r.say('你也看一眼', b.conv); await replied(r, '也看过了', b.conv);
  const got = botReqs(r).at(-1)?.body ?? '';
  expect(got).toContain('上一个用浏览器的是「主对话」');
  expect(got).not.toContain('正在用浏览器');
}, 30000);

const JIA = { of: 'cnv-a', name: '甲名' };
const YI = { of: 'cnv-b', name: '乙名' };
async function hands(r: Parameters<typeof rules>[0] = []) {
  const b = await browserRig(rules(r), true, undefined, { solo: true });
  cleanups.push(() => b.hub.close());
  const use = async (who: { of: string; name: string }, turnId: string, name: string, args: object = {}, signal = new AbortController().signal) => {
    const base = toolEnv();
    const env = { ...base, turn: { ...base.turn, turnId, who, signal } } as ToolEnv;
    const tool = b.hub.tools(env).find((t) => t.name === `mcp__browser__${name}`);
    if (!tool) throw new Error(`没有工具 ${name}`);
    return ((await tool.execute('c', args as never)).content[0] as { text: string }).text;
  };
  return { ...b, use, names: () => b.calls().map((c) => c.tool) };
}

it('甲正在用浏览器：乙被挡、没动到浏览器也不给主人出卡；甲说完了乙能用，只头一次说上一个是谁', async () => {
  const b = await hands([['a.com', 'ask']]);
  await b.use(JIA, 't-a', 'browser_navigate', { url: 'http://x/' });
  expect(await b.use(YI, 't-b', 'browser_navigate', { url: 'https://a.com/' })).toBe('「甲名」正在用浏览器，等它做完再来');
  expect(b.names()).toEqual(['browser_navigate']);
  expect(b.asks).toEqual([]);

  b.hub.release('t-a');
  expect(await b.use(YI, 't-b', 'browser_snapshot')).toMatch(/^上一个用浏览器的是「甲名」/);
  expect(await b.use(YI, 't-b', 'browser_snapshot')).not.toContain('上一个用浏览器的是');
});

it('停掉的一轮有一步晚到：不执行，也不会把浏览器重新占住', async () => {
  const b = await hands();
  await b.use(JIA, 't-a', 'browser_navigate', { url: 'http://x/' });
  b.hub.release('t-a');
  expect(await b.use(JIA, 't-a', 'browser_snapshot', {}, AbortSignal.abort())).toBe('已停止，未投递这一步');
  expect(await b.use(YI, 't-b', 'browser_snapshot')).not.toContain('正在用浏览器');
  expect(b.names()).toEqual(['browser_navigate', 'browser_snapshot']);
});

it('同一条对话的下一轮接着用：不提上一个是谁，上一轮看到的元素照样能点', async () => {
  const b = await hands();
  await b.use(JIA, 't-1', 'browser_navigate', { url: 'http://x/' });
  b.hub.release('t-1');
  expect(await b.use(JIA, 't-2', 'browser_click', { target: 'e2' })).not.toContain('上一个用浏览器的是');
  expect(b.names()).toEqual(['browser_navigate', 'browser_click']);
});

it('中间换过一件活：照着自己以前看到的元素点不到，要先重新看页面', async () => {
  const b = await hands();
  await b.use(JIA, 't-1', 'browser_navigate', { url: 'http://x/' });
  b.hub.release('t-1');
  await b.use(YI, 't-2', 'browser_snapshot');
  b.hub.release('t-2');
  const out = await b.use(JIA, 't-3', 'browser_click', { target: 'e2' });
  expect(out).toContain('上一个用浏览器的是「乙名」');
  expect(out).toContain('browser_snapshot');
  expect(b.names()).not.toContain('browser_click');
  expect(b.asks).toEqual([]);
});

async function worker() {
  const b = await hands();
  const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-hands-')));
  cleanups.push(() => ledger.close());
  ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES ('tkt-1','整理笔记','g','running','{}','now','now')").run();
  const events: Record<string, unknown>[] = [];
  const wt = new WorkerTools({ hub: () => b.hub, ledger, event: (_id, _kind, payload) => events.push(payload as Record<string, unknown>), update: () => undefined });
  const grant = await wt.open({ ticketId: 'tkt-1', assignmentId: 'asg-1', tmp: mkdtempSync('/tmp/yt-'), allow: ['browser'] });
  if (!grant) throw new Error('没开口');
  cleanups.push(() => grant.close());
  const client = new Client({ name: 'worker', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BRIDGE], env: { PATH: process.env.PATH ?? '', YUAN_MCP_SOCKET: grant.socket, YUAN_MCP_TOKEN: grant.token }, stderr: 'ignore' }));
  cleanups.push(() => client.close());
  const run = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name: `browser__${name}`, arguments: args });
    return { isError: r.isError === true, text: (r.content as { text: string }[])[0]?.text ?? '' };
  };
  const cards = () => ledger.db.prepare("SELECT id,detail FROM approvals WHERE action='worker_permission'").all();
  return { ...b, grant, run, events, cards };
}

it('工人占着时元被挡，报的是那张票的标题；工人收工马上放开', async () => {
  const w = await worker();
  await w.run('browser_navigate', { url: 'http://x/' });
  expect(await w.use(JIA, 't-a', 'browser_snapshot')).toBe('「整理笔记」正在用浏览器，等它做完再来');
  w.grant.close();
  expect(await w.use(JIA, 't-a', 'browser_snapshot')).toMatch(/^上一个用浏览器的是「整理笔记」/);
});

it('工人收工以后主人才批那张卡：core 代做完马上放开，元不用干等', async () => {
  const w = await worker();
  await w.run('browser_navigate', { url: 'http://x/' });
  await w.run('browser_click', { element: '发送', target: 'e4' });
  const card = w.cards()[0] as { detail: string };
  w.grant.close();
  expect(await externalToolExecutor(() => w.hub)({ detail: JSON.parse(card.detail) as Record<string, unknown>, ticket: { id: 'tkt-1', title: '整理笔记' } } as never)).toContain('已执行 browser.browser_click');
  expect(await w.use(JIA, 't-a', 'browser_snapshot')).toMatch(/^上一个用浏览器的是「整理笔记」/);
});

it('工人没收工但两分钟没再动浏览器：元可以用了', async () => {
  const w = await worker();
  vi.useFakeTimers({ toFake: ['Date'] });
  await w.run('browser_navigate', { url: 'http://x/' });
  vi.setSystemTime(Date.now() + 2 * 60_000);
  expect(await w.use(JIA, 't-a', 'browser_snapshot')).toContain('正在用浏览器');
  vi.setSystemTime(Date.now() + 1);
  expect(await w.use(JIA, 't-a', 'browser_snapshot')).toMatch(/^上一个用浏览器的是「整理笔记」/);
});

it('元占着时工人来用：拿到报错、记 busy、不出审批卡', async () => {
  const w = await worker();
  await w.use(JIA, 't-a', 'browser_navigate', { url: 'http://x/' });
  expect(await w.run('browser_click', { element: '发送', target: 'e4' })).toEqual({ isError: true, text: '「甲名」正在用浏览器，等它做完再来' });
  expect(w.events).toEqual([{ tool: 'browser.browser_click', outcome: 'busy' }]);
  expect(w.cards()).toEqual([]);
  expect(w.names()).toEqual(['browser_navigate']);
});

it('0069：岗位认领里的浏览器、Chrome、电脑操控去掉，别的和顺序不动', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-mig-')); cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const db = new Database(join(dir, 'ledger.db'));
  const migrations = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(migrations).filter((f) => Number(f.slice(0, 4)) <= 68).sort()) db.exec(readFileSync(new URL(f, migrations), 'utf8'));
  db.pragma('user_version = 68');
  const before = [['browser', 'gmail', 'computer'], ['browser', 'computer'], ['chrome'], ['b', 'a'], []];
  const insert = db.prepare("INSERT INTO bots(id,name,role,status,created_at,mcp) VALUES(?,?,'岗','live','2026-12-04T00:00:00Z',?)");
  before.forEach((mcp, i) => insert.run(`bot-${i}`, `岗${i}`, JSON.stringify(mcp)));
  db.close();
  const ledger = new Ledger(dir);
  try {
    expect((ledger.db.prepare('SELECT mcp FROM bots ORDER BY id').all() as { mcp: string }[]).map((r) => JSON.parse(r.mcp) as string[]))
      .toEqual([['gmail'], [], [], ['b', 'a'], []]);
  } finally { ledger.close(); }
});
