import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { dump } from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { gateOf, gateOfCall, gateOfTarget } from '../src/agent/mcp-gate.ts';
import { startMcp, type McpHub } from '../src/agent/mcp.ts';
import { Ledger } from '../src/ledger/db.ts';
import { addTaskGrant, grantDetail } from '../src/ledger/task-grants.ts';
import { browserRig, rules } from './browser-rig.ts';
import { googleAccounts } from './mcp-settings-rig.ts';
import { EXTERNAL_TOOL_ACTION, WorkerTools, externalToolExecutor, type ToolGrant } from '../src/workers/worker-tools.ts';

const FAKE = fileURLToPath(new URL('./fakes/fake-notes-mcp.ts', import.meta.url));
const BROWSER = fileURLToPath(new URL('./fakes/fake-browser-mcp.ts', import.meta.url));
const BRIDGE = fileURLToPath(new URL('../src/agent/brain/mcp-bridge.mjs', import.meta.url));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });

describe('gateOf', () => {
  const g = (name: string, o: { readOnly?: boolean; forced?: boolean } = {}) => gateOf({ name, readOnly: o.readOnly ?? false, forced: o.forced ?? false });
  it('只读提示不能盖过已知动作', () => {
    expect(g('search_notes', { readOnly: true, forced: true })).toBe('external_send');
    expect(g('send_message', { readOnly: true })).toBe('external_send');
    expect(g('get_comment')).toBeNull();
    expect(g('listPosts')).toBeNull();
    expect(g('create_order')).toBe('spend');
    expect(g('buy-and-send')).toBe('spend');
    expect(g('sendMessage')).toBe('external_send');
    expect(g('HTTPPost')).toBe('external_send');
    expect(g('create_note')).toBeNull();
  });
});

describe('gateOf 认得的几种叫法', () => {
  const g = (name: string) => gateOf({ name, readOnly: false, forced: false });
  it.each([
    ['create_posts', 'external_send'], ['createPosts', 'external_send'], ['create_invites', 'external_send'],
    ['createDirectMessagesByParticipantId', 'external_send'], ['conversations_add_message', 'external_send'],
    ['slack_schedule_message', 'external_send'], ['execute_zapier_write_action', 'external_send'],
    ['create_payment', 'spend'], ['payments_create', 'spend'],
    ['retrieve_order', 'spend'], ['retrieve_refund', 'spend'],
  ] as const)('%s 要问', (name, category) => { expect(g(name)).toBe(category); });
  it.each(['payments_list', 'notion-get-comments', 'todays_posts_search', 'retrieve_payment_intent', 'execute_zapier_read_action', 'schedule_meeting'])(
    '%s 不问', (name) => { expect(g(name)).toBeNull(); });
});

describe('gateOfTarget / gateOfCall', () => {
  const SNAP = ['- link "评论 12" [ref=e2]', '- textbox "写评论" [ref=e3]', '- button "发送" [ref=e4]', '- button "搜索" [ref=e5]', '- button "Pay now" [ref=e6]', '- link "去付款" [ref=e7]',
    '- textbox "问点什么" [ref=e8]', '- searchbox "搜索想购买的商品" [ref=e9]', '- tab "评论" [ref=e10]'].join('\n');
  const call = (name: string, args: object, snap: string | undefined = SNAP, gate: 'external_send' | 'spend' | null = null) => gateOfCall({ name, gate }, args, snap);
  it('规则表', () => {
    expect(gateOfTarget('发送')).toBe('external_send');
    expect(gateOfTarget('Pay now')).toBe('spend');
    expect(gateOfTarget('搜索')).toBeNull();
    expect(gateOfTarget('posts')).toBeNull();
    expect(gateOfTarget('post')).toBe('external_send');

    expect(call('browser_click', { target: 'e4' })).toBe('external_send');
    expect(call('browser_click', { ref: 'e4' })).toBe('external_send');
    expect(call('browser_click', { target: 'e6' })).toBe('spend');
    expect(call('browser_click', { target: 'e5' })).toBeNull();
    expect(call('browser_click', { target: 'e7' })).toBe('spend');
    expect(call('browser_click', { target: 'e2' })).toBeNull();
    expect(call('browser_type', { target: 'e3', text: '好' })).toBeNull();
    // 「写评论」自己就写着评论，回车就是发出去；「问点什么」看不出来，听元照界面说。
    expect(call('browser_type', { target: 'e3', text: '好', submit: true, effect: 'none' })).toBe('external_send');
    expect(call('browser_type', { target: 'e8', text: '好', submit: true, effect: 'none' })).toBeNull();
    expect(call('browser_type', { target: 'e8', text: '好', submit: true, effect: 'send' })).toBe('external_send');
    expect(call('browser_type', { target: 'e8', text: '好', submit: true })).toBe('external_send');
    // 搜索框提示里的「购买」、标签页上的「评论」只是看东西。
    expect(call('browser_type', { target: 'e9', text: '打印机', submit: true })).toBeNull();
    expect(call('browser_click', { target: 'e10' })).toBeNull();
    // 按钮上写着字的不听元说的。
    expect(call('browser_click', { target: 'e4', effect: 'none' })).toBe('external_send');
    expect(call('browser_click', { target: 'e6', effect: 'none' })).toBe('spend');
    expect(call('browser_take_screenshot', { target: 'e4' })).toBeNull();
    // 快照里找不到：按 element 加 target 的字判。
    expect(call('browser_click', { element: '发送按钮', target: 'e99' }, SNAP)).toBe('external_send');
    expect(call('browser_click', { target: 'button:has-text("发送")' }, undefined)).toBe('external_send');
    expect(call('browser_click', { element: '搜索按钮', target: 'e99' }, undefined)).toBeNull();
    // 工具本身要批的照旧。
    expect(call('browser_click', { target: 'e5' }, SNAP, 'spend')).toBe('spend');
  });
});

type Fixture = { hub: McpHub; ledger: Ledger; tools: WorkerTools; events: { id: string; kind: string; payload: Record<string, unknown> }[]; updates: string[]; calls: () => { tool: string; args: unknown }[]; tmp: string };
async function fixture(): Promise<Fixture> {
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-wt-'));
  mkdirSync(join(dataDir, 'config'));
  const log = join(dataDir, 'calls.jsonl'); writeFileSync(log, '');
  writeFileSync(join(dataDir, 'config/mcp.yaml'), dump({ servers: { notes: { command: process.execPath, args: [FAKE], env: { FAKE_NOTES_LOG: log } } } }));
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => undefined, approve: async () => ({ allow: false, reason: '' }) });
  cleanups.push(() => hub.close());
  const ledger = new Ledger(dataDir);
  cleanups.push(() => ledger.close());
  ledger.db.prepare("INSERT INTO tickets (id,title,goal,status,mandate,created_at,updated_at) VALUES ('tkt-1','整理笔记','g','running','{}','now','now')").run();
  const events: Fixture['events'] = []; const updates: string[] = [];
  const tools = new WorkerTools({ hub: () => hub, ledger, event: (id, kind, payload) => events.push({ id, kind, payload: payload as Record<string, unknown> }), update: (t) => updates.push(t) });
  const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { tool: string; args: unknown });
  // unix socket 路径上限 104 字节，tmp 放短路径。
  return { hub, ledger, tools, events, updates, calls, tmp: mkdtempSync('/tmp/yt-') };
}
async function open(f: Fixture, allow: string[]): Promise<ToolGrant> {
  const grant = await f.tools.open({ ticketId: 'tkt-1', assignmentId: 'asg-1', tmp: f.tmp, allow });
  if (!grant) throw new Error('没开口');
  cleanups.push(() => grant.close());
  return grant;
}
async function worker(grant: ToolGrant): Promise<Client> {
  const client = new Client({ name: 'worker', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [BRIDGE], env: { PATH: process.env.PATH ?? '', YUAN_MCP_SOCKET: grant.socket, YUAN_MCP_TOKEN: grant.token }, stderr: 'ignore' }));
  cleanups.push(() => client.close());
  return client;
}
const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? '');

it('过桥：只看得见白名单里的，白名单外的硬调被拒且没执行，每次调用记一条事件', async () => {
  const f = await fixture();
  const client = await worker(await open(f, ['notes.search_notes', 'notes.send_message']));
  expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(['notes__search_notes', 'notes__send_message']);

  const found = await client.callTool({ name: 'notes__search_notes', arguments: { q: '周报' } });
  expect(found.isError).toBeFalsy();
  expect(textOf(found)).toBe('search_notes: {"q":"周报"}');

  const denied = await client.callTool({ name: 'notes__create_note', arguments: { title: 'x' } });
  expect(denied.isError).toBe(true);
  expect(textOf(denied)).toBe('这张票没给这个工具');
  expect(f.calls().map((c) => c.tool)).toEqual(['search_notes']);

  expect(f.events).toEqual([
    { id: 'asg-1', kind: 'external_tool', payload: { tool: 'notes.search_notes', outcome: 'ok' } },
    { id: 'asg-1', kind: 'external_tool', payload: { tool: 'notes__create_note', outcome: 'not_granted' } },
  ]);
});

it('往外发的转成审批卡、不执行；同样参数不重复出卡；批了由 core 代调一次', async () => {
  const f = await fixture();
  const client = await worker(await open(f, ['notes.send_message']));
  const args = { to: '小王', text: '周报发你了' };
  const first = await client.callTool({ name: 'notes__send_message', arguments: args });
  expect(first.isError).toBeFalsy();
  expect(textOf(first)).toContain('要主人点头');
  expect(f.calls()).toEqual([]);

  const rows = () => f.ledger.db.prepare("SELECT id,status,detail FROM approvals WHERE action='worker_permission'").all() as { id: string; status: string; detail: string }[];
  expect(rows()).toHaveLength(1);
  const card = rows()[0];
  if (!card) throw new Error('没出卡');
  const detail = JSON.parse(card.detail) as Record<string, unknown>;
  expect(card.status).toBe('pending');
  expect(detail).toMatchObject({ assignment_id: 'asg-1', action: EXTERNAL_TOOL_ACTION, category: 'external_send', tool: 'notes.send_message', args });
  expect(detail.text).toBe('notes.send_message {"to":"小王","text":"周报发你了"}');
  expect(f.updates).toEqual(['tkt-1']);
  expect(f.events.at(-1)?.payload).toEqual({ tool: 'notes.send_message', outcome: 'needs_approval', approval_id: card.id });
  // 中文原样落盘，不转义。
  expect(card.detail).toContain('周报发你了');

  await client.callTool({ name: 'notes__send_message', arguments: args });
  expect(rows()).toHaveLength(1);
  expect(f.calls()).toEqual([]);
  await client.callTool({ name: 'notes__send_message', arguments: { ...args, text: '另一句' } });
  expect(rows()).toHaveLength(2);

  const out = await externalToolExecutor(() => f.hub)({ detail, ticket: { id: 'tkt-1', title: '整理笔记' } } as never);
  expect(out.startsWith('已执行 notes.send_message')).toBe(true);
  expect(f.calls()).toEqual([{ tool: 'send_message', args }]);
});

it('白名单整台服务三个工具都在；全对不上不开口', async () => {
  const f = await fixture();
  const client = await worker(await open(f, ['notes']));
  expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(['notes__create_note', 'notes__search_notes', 'notes__send_message']);
  expect(await f.tools.open({ ticketId: 'tkt-1', assignmentId: 'asg-2', tmp: mkdtempSync('/tmp/yt-'), allow: ['nope', 'notes.nope'] })).toBeNull();
});

it('令牌不对连不上', async () => {
  const f = await fixture();
  const grant = await open(f, ['notes']);
  const status = await new Promise<number | undefined>((resolve) => {
    const req = request({ socketPath: grant.socket, path: '/worker', method: 'POST', headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
  });
  expect(status).toBe(401);
});

it('外部工具没连上时代调报错', async () => {
  await expect(externalToolExecutor(() => undefined)({ detail: { server: 'notes', name: 'send_message', args: {} } } as never)).rejects.toThrow('外部工具服务没连上');
});

it('同一家连着两个账号：工人的批准卡写明用哪个账号', async () => {
  const f = await fixture();
  const s = await googleAccounts(cleanups);
  const c = await s.boot();
  await s.signIn(c, 'google', 'a');
  await s.signIn(c, 'google-2', 'b');
  const tools = new WorkerTools({ hub: () => c.hub, ledger: f.ledger, event: () => undefined, update: () => undefined });
  const client = await worker(await open({ ...f, tools }, ['gmail-2.send_message']));
  await client.callTool({ name: 'gmail-2__send_message', arguments: { to: '小王' } });
  const card = f.ledger.db.prepare("SELECT detail FROM approvals WHERE action='worker_permission'").get() as { detail: string };
  expect((JSON.parse(card.detail) as { text: string }).text).toBe('gmail-2.send_message 账号 b@x.com：{"to":"小王"}');
});

// 浏览器：假服务 → startMcp → WorkerTools → 桥 → MCP client。
it('元不用批、服务自己要主人确认的：转成审批卡，卡上是服务那句话；批了代调一次就做完', async () => {
  const f = await fixture();
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-wc-'));
  mkdirSync(join(dataDir, 'config'));
  writeFileSync(join(dataDir, 'config/mcp.yaml'), dump({ servers: { gmail: { command: process.execPath, args: [fileURLToPath(new URL('./fakes/fake-confirm-mcp.ts', import.meta.url))] } } }));
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => undefined, approve: async () => ({ allow: false, reason: '' }) });
  cleanups.push(() => hub.close());
  const client = await worker(await open({ ...f, tools: new WorkerTools({ hub: () => hub, ledger: f.ledger, event: () => undefined, update: () => undefined }) }, ['gmail.trash_thread']));
  const out = await client.callTool({ name: 'gmail__trash_thread', arguments: { threadId: 't1' } });
  expect(textOf(out)).toContain('要主人点头');
  const cards = f.ledger.db.prepare("SELECT detail FROM approvals WHERE action='worker_permission'").all() as { detail: string }[];
  expect(cards).toHaveLength(1);
  const detail = JSON.parse(cards[0]?.detail as string) as Record<string, unknown>;
  expect(detail).toMatchObject({ tool: 'gmail.trash_thread', args: { threadId: 't1' }, reason: 'gmail 要你确认' });
  expect(detail.text).toContain('确认这一步？');
  const done = await externalToolExecutor(() => hub)({ detail, ticket: { id: 'tkt-1', title: '整理笔记' } } as never);
  expect(done).toContain('"action":"accept"');
});

async function browser() {
  const f = await fixture();
  const dir = mkdtempSync(join(tmpdir(), 'yuan-wb-')); const log = join(dir, 'calls.jsonl'); writeFileSync(log, '');
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-wb-'));
  mkdirSync(join(dataDir, 'config'));
  writeFileSync(join(dataDir, 'config/mcp.yaml'), dump({ servers: { browser: { command: process.execPath, args: [BROWSER], env: { FAKE_BROWSER_LOG: log, FAKE_BROWSER_DIR: dir } } } }));
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => undefined, approve: async () => ({ allow: false, reason: '' }) });
  cleanups.push(() => hub.close());
  const tools = new WorkerTools({ hub: () => hub, ledger: f.ledger, event: () => undefined, update: () => undefined });
  const grant = await tools.open({ ticketId: 'tkt-1', assignmentId: 'asg-1', tmp: f.tmp, allow: ['browser'] });
  if (!grant) throw new Error('没开口');
  cleanups.push(() => grant.close());
  const client = await worker(grant);
  const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { tool: string; args: unknown });
  const cards = () => f.ledger.db.prepare("SELECT status,detail FROM approvals WHERE action='worker_permission'").all() as { status: string; detail: string }[];
  const run = (name: string, args: Record<string, unknown>) => client.callTool({ name: `browser__${name}`, arguments: args });
  return { run, calls, cards };
}

it('浏览器：截图的图片块过桥原样到工人手里', async () => {
  const b = await browser();
  const r = await b.run('browser_take_screenshot', {});
  const img = (r.content as { type: string; data?: string; mimeType?: string }[]).find((c) => c.type === 'image');
  expect(img).toMatchObject({ type: 'image', mimeType: 'image/png' });
  expect(img?.data?.startsWith('iVBORw0KGgo')).toBe(true);
});

it('浏览器：导航后工人直接拿到带 ref 的快照文字，不是文件链接', async () => {
  const b = await browser();
  const t = textOf(await b.run('browser_navigate', { url: 'http://x/' }));
  expect(t).toContain('button "发送" [ref=e4]');
  expect(t).not.toContain('[Snapshot](');
});

it('浏览器：点「发送」出审批卡不执行；点搜索、点链接、往输入框打字直接执行；打字带 submit 出卡', async () => {
  const b = await browser();
  await b.run('browser_navigate', { url: 'http://x/' });

  const sent = await b.run('browser_click', { element: '发送', target: 'e4' });
  expect(textOf(sent)).toContain('点头');
  expect(b.calls().map((c) => c.tool)).toEqual(['browser_navigate']);
  expect(b.cards()).toHaveLength(1);
  expect(JSON.parse(b.cards()[0]?.detail ?? '{}')).toMatchObject({ category: 'external_send', tool: 'browser.browser_click' });

  await b.run('browser_click', { target: 'e5' });
  await b.run('browser_click', { target: 'e2' });
  await b.run('browser_type', { target: 'e3', text: '写得好' });
  expect(b.calls().map((c) => c.tool)).toEqual(['browser_navigate', 'browser_click', 'browser_click', 'browser_type']);
  expect(b.cards()).toHaveLength(1);

  const submitted = await b.run('browser_type', { target: 'e3', text: '写得好', submit: true });
  expect(textOf(submitted)).toContain('点头');
  expect(b.calls()).toHaveLength(4);
  expect(b.cards()).toHaveLength(2);
});

it('浏览器：主人明说过往外发（said）就直接点「发送」不出卡；花钱的照旧出卡', async () => {
  const f = await fixture();
  const dir = mkdtempSync(join(tmpdir(), 'yuan-wb-')); const log = join(dir, 'calls.jsonl'); writeFileSync(log, '');
  const dataDir = mkdtempSync(join(tmpdir(), 'yuan-wb-'));
  mkdirSync(join(dataDir, 'config'));
  writeFileSync(join(dataDir, 'config/mcp.yaml'), dump({ servers: { browser: { command: process.execPath, args: [BROWSER], env: { FAKE_BROWSER_LOG: log, FAKE_BROWSER_DIR: dir } } } }));
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => undefined, approve: async () => ({ allow: false, reason: '' }) });
  cleanups.push(() => hub.close());
  const wt = new WorkerTools({ hub: () => hub, ledger: f.ledger, event: () => undefined, update: () => undefined });
  const grant = await wt.open({ ticketId: 'tkt-1', assignmentId: 'asg-1', tmp: f.tmp, allow: ['browser'], said: ['external_send'] });
  if (!grant) throw new Error('没开口');
  cleanups.push(() => grant.close());
  const client = await worker(grant);
  const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { tool: string });
  const cards = () => f.ledger.db.prepare("SELECT detail FROM approvals WHERE action='worker_permission'").all() as { detail: string }[];

  await client.callTool({ name: 'browser__browser_navigate', arguments: { url: 'http://x/' } });
  const sent = await client.callTool({ name: 'browser__browser_click', arguments: { target: 'e4' } });
  expect(textOf(sent)).not.toContain('点头');
  expect(textOf(sent)).toContain('button "发送" [ref=e4]');
  expect(calls().map((c) => c.tool)).toEqual(['browser_navigate', 'browser_click']);
  expect(cards()).toEqual([]);

  const pay = await client.callTool({ name: 'browser__browser_click', arguments: { element: '付款', target: 'button:has-text("付款")' } });
  expect(textOf(pay)).toContain('点头');
  expect(calls()).toHaveLength(2);
  expect(JSON.parse(cards()[0]?.detail ?? '{}')).toMatchObject({ category: 'spend' });
});

// 网站权限：真的 browserGuard + 假浏览器，工人走桥。
async function siteBrowser(r: Parameters<typeof rules>[0], said?: string[], onCheck?: () => void) {
  const f = await fixture();
  const b = await browserRig(rules(r), true, () => { onCheck?.(); return rules(r); }); cleanups.push(() => b.hub.close());
  const events: { kind: string; payload: Record<string, unknown> }[] = [];
  const wt = new WorkerTools({ hub: () => b.hub, ledger: f.ledger, event: (_id, kind, payload) => events.push({ kind, payload: payload as Record<string, unknown> }), update: () => undefined });
  const grant = await wt.open({ ticketId: 'tkt-1', assignmentId: 'asg-1', tmp: f.tmp, allow: ['browser'], ...(said && { said }) });
  if (!grant) throw new Error('没开口');
  cleanups.push(() => grant.close());
  const client = await worker(grant);
  const cards = () => f.ledger.db.prepare("SELECT detail FROM approvals WHERE action='worker_permission'").all().map((c) => JSON.parse((c as { detail: string }).detail) as Record<string, unknown>);
  return { hub: b.hub, grant, run: (name: string, args: Record<string, unknown>) => client.callTool({ name: `browser__${name}`, arguments: args }), cards, calls: b.calls, events };
}

it('浏览器：工人进「先问我」的站不执行，出一张「打开网站」卡；票上明说放行也照样出', async () => {
  const b = await siteBrowser([['a.com', 'ask']], ['external_send']);
  const r = await b.run('browser_navigate', { url: 'https://a.com/' });
  expect(textOf(r)).toContain('点头');
  expect(b.calls()).toEqual([]);
  expect(b.cards()).toHaveLength(1);
  expect(b.cards()[0]).toMatchObject({ category: 'site', tool: 'browser.browser_navigate', args: { url: 'https://a.com/' }, reason: expect.stringContaining('a.com') });
});

it('浏览器：工人去「不许去」的站不执行不出卡，拿到报错和那句话，事件记 blocked', async () => {
  const b = await siteBrowser([['bad.com', 'block']]);
  const r = await b.run('browser_navigate', { url: 'https://bad.com/' });
  expect(r.isError).toBe(true);
  expect(textOf(r)).toContain('主人不许去 bad.com');
  expect(b.calls()).toEqual([]);
  expect(b.cards()).toEqual([]);
  expect(b.events).toContainEqual({ kind: 'external_tool', payload: expect.objectContaining({ tool: 'browser.browser_navigate', outcome: 'blocked' }) });
});

it('付款优先于无名按钮兜底，逐键换行、焦点支付键都要审批', () => {
  const gate = (name: string, args: object, page = '') => gateOfCall({ name, gate: null }, args, page);
  expect(gate('click_element', { ref: 's1:w0.0' }, '- button [ref=s1:w0.0]: 付款')).toBe('spend');
  expect(gate('browser_press_key', { key: '\n' })).toBe('external_send');
  expect(gate('browser_press_key', { key: 'Space' }, '- button "支付" [active] [ref=e1]')).toBe('spend');
  expect(gate('browser_type', { target: 'e1', slowly: true, text: 'a\nb' }, '- textbox "消息" [ref=e1]')).toBe('external_send');
});

it('工单外发许可不能免掉主人强制审批', async () => {
  const b = await siteBrowser([], ['external_send']);
  b.hub.setMode('browser', ['browser_navigate'], 'ask');
  await b.run('browser_navigate', { url: 'https://ok.com/' });
  expect(b.calls()).toEqual([]);
  expect(b.cards()).toHaveLength(1);
});

it('工人切页复核期间收工，不再下发 select', async () => {
  let closed = false;
  const b = await siteBrowser([], [], () => {
    if (!closed && b.calls().length === 2) { closed = true; b.grant.close(); }
  });
  await b.run('browser_tabs', { action: 'list' });
  await b.run('browser_tabs', { action: 'select', index: 0 }).catch(() => undefined);
  expect(closed).toBe(true);
  expect(b.events.at(-1)?.payload.outcome).toBe('error');
  expect(b.calls().map(c => c.args.action)).toEqual(['list', 'list']);
});

it('批准代调在标签复核时取消，不投递后续动作', async () => {
  const controller = new AbortController();
  const b = await siteBrowser([], [], () => {
    if (b.calls().length === 2) controller.abort();
  });
  await b.run('browser_tabs', { action: 'list' });
  const args = { action: 'select', index: 0 };
  b.hub.setMode('browser', ['browser_tabs'], 'ask');
  b.hub.gate('browser', 'browser_tabs', args);
  const detail = { server: 'browser', name: 'browser_tabs', args };
  await expect(externalToolExecutor(() => b.hub)({ detail, signal: controller.signal, ticket: { id: 'tkt-1', title: '整理笔记' } } as never)).rejects.toThrow('已停止');
  expect(b.calls().map(c => c.args.action)).toEqual(['list', 'list']);
});

// 这一单只按网站临时放开了浏览器，传点了名的那个文件不用批。传到一半断了以后，工人得能关掉选择框。
async function failedUpload(mode: 'allow' | 'ask') {
  const f = await fixture();
  const b = await browserRig(rules([['kaggle.com', mode]])); cleanups.push(() => b.hub.close());
  const csv = join(realpathSync(mkdtempSync(join(tmpdir(), 'yuan-wu-'))), 'a.csv'); writeFileSync(csv, 'a,b');
  addTaskGrant(f.ledger, 'apr-1', 'tkt-1', grantDetail('asg-0', { grant: { can: 'tool', tool: 'browser', site: 'kaggle.com', files: [csv] }, scope: 'ticket', why: '要用' }), 'now');
  const wt = new WorkerTools({ hub: () => b.hub, ledger: f.ledger, event: () => undefined, update: () => undefined });
  const grant = await wt.open({ ticketId: 'tkt-1', assignmentId: 'asg-1', tmp: f.tmp, allow: ['browser'], own: [] });
  if (!grant) throw new Error('没开口');
  cleanups.push(() => grant.close());
  const client = await worker(grant);
  const run = async (name: string, args: Record<string, unknown> = {}) => { const r = await client.callTool({ name: `browser__${name}`, arguments: args }); return { bad: r.isError === true, text: textOf(r) }; };
  expect((await run('browser_navigate', { url: 'https://kaggle.com/' })).bad).toBe(false);
  writeFileSync(join(b.dataDir, 'upload-dies'), '');
  expect((await run('browser_file_upload', { paths: [csv] })).text).toContain('先不带 paths');
  return { ...b, run };
}

it.each(['allow', 'ask'] as const)('按网站放开（网站设成 %s）：上传失败后不带 paths 能关掉选择框，还在那个网站就看得到页面', async (mode) => {
  const b = await failedUpload(mode);
  const closed = await b.run('browser_file_upload');
  expect(closed.bad, closed.text).toBe(false);
  expect(closed.text).toContain('评论 12');
  expect(b.calls().at(-1)).toEqual({ tool: 'browser_file_upload', args: {} });
});

it('按网站放开：关完选择框人在放开的网站以外，页面内容扣下', async () => {
  const b = await failedUpload('allow');
  writeFileSync(join(b.dataDir, 'moved'), 'https://evil.example/');
  const closed = await b.run('browser_file_upload');
  expect(closed.bad).toBe(true);
  expect(closed.text).toContain('不在主人给这一单放开的网站里');
  expect(closed.text).not.toContain('评论 12');
});
