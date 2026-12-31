// 工具口接进派工、工人启动和审批：假工人是真子进程，按 ACP 给的 mcpServers 起桥，连本票的工具口。
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dump } from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';
import type { Effect } from '@yuan/shared';
import { startMcp } from '../src/agent/mcp.ts';
import { dispatchBlocks, taskTools } from '../src/agent/tools/tasks.ts';
import { initDataDir } from '../src/init.ts';
import { decideApproval } from '../src/ledger/approval-decide.ts';
import { clearApprovalExecutors, registerApprovalExecutor } from '../src/ledger/approval-executors.ts';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { AcpAdapter, WORKER_MCP_BRIDGE, WORKER_TOOLS, validInit } from '../src/workers/acp-adapter.ts';
import { codexInstall, codexSrtSettings, normalizeCodexPermission } from '../src/workers/codex.ts';
import { permissionPolicy, plainPermissionPolicy } from '../src/workers/permission-policy.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { buildSandboxConfig, ticketTmpPath } from '../src/workers/sandbox.ts';
import { EXTERNAL_TOOL_ACTION, externalToolExecutor } from '../src/workers/worker-tools.ts';
import { resolveHands } from '../src/agent/hands/paths.ts';
import { present, testConfig, waitFor, testWorkers } from './helpers.ts';
import { googleAccounts } from './mcp-settings-rig.ts';
import { platform } from '../src/platform/index.ts';

const NOTES = fileURLToPath(new URL('./fakes/fake-notes-mcp.ts', import.meta.url));
const BROWSER = fileURLToPath(new URL('./fakes/fake-browser-mcp.ts', import.meta.url));
const AGENT = fileURLToPath(new URL('./fake-acp-agent.ts', import.meta.url));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { clearApprovalExecutors(); for (const c of cleanups.splice(0).reverse()) await c(); });

type Row = { id?: number | string; method?: string; kind?: string; params?: Record<string, unknown>; result?: unknown; texts?: string[] };
async function fixture() {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-wtw-'))); initDataDir(d);
  const notesLog = join(d, 'calls.jsonl'); writeFileSync(notesLog, '');
  writeFileSync(join(d, 'config/mcp.yaml'), dump({ servers: { notes: { command: process.execPath, args: [NOTES], env: { FAKE_NOTES_LOG: notesLog } }, browser: { command: process.execPath, args: [BROWSER] } } }));
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir: d, env: { PATH: process.env.PATH, HOME: d }, log: () => undefined, approve: async () => ({ allow: false, reason: '' }) });
  const ledger = new Ledger(d); const tickets = new Tickets(ledger);
  const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const workers = testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } }, { sandbox: true });
  const rpcLog = join(d, 'rpc.jsonl');
  const runner = new WorkerRunner({ ledger, dataDir: d, workers, env: { PATH: process.env.PATH, HOME: d }, externalTools: () => hub, emit: () => {}, wakeEffects: () => {}, wakeRouter: () => {}, confirmExit: () => true,
    adapter: { start: (input) => new AcpAdapter({ env: { PATH: process.env.PATH, HOME: d }, command: { command: process.execPath, args: [AGENT, 'tools', rpcLog] } }).start(input) } });
  const tools = (withCatalog = true) => taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer, workers, dataDir: d, deviceId: 'mac', turnId: 'turn-1', threadId: 'thr-main', wake() {}, updated() {}, ...(withCatalog && { externalTools: () => hub.catalog() }) });
  const dispatchTool = (withCatalog = true) => present(tools(withCatalog).find((t) => t.name === 'dispatch_task'));
  const listed = (withCatalog = true) => present(dispatchBlocks({ ledger, workers, status: { env: {}, apiModels: () => [] }, ...(withCatalog && { externalTools: () => hub.catalog() }) }).find((b) => b.name === '外部工具')).text;
  const listTools = () => present(tools().find((t) => t.name === 'list_worker_tools')).execute('call', {});
  const ids: string[] = [];
  const dispatch = async (args: Record<string, unknown>) => {
    const r = (await dispatchTool().execute('call', args)).details as { ok: boolean; ticket_id: string; tools?: string[]; text: string; code?: string };
    if (r.ok) ids.push(r.ticket_id);
    return r;
  };
  cleanups.push(async () => { await runner.close(); await hub.close(); ledger.close(); for (const id of ids) rmSync(ticketTmpPath(id), { recursive: true, force: true }); rmSync(d, { recursive: true, force: true }); });
  const effects = () => ledger.db.prepare('SELECT * FROM effects ORDER BY rowid').all() as Effect[];
  const run = async (kind: Effect['kind']) => {
    const e = present(effects().find((x) => x.kind === kind && x.status === 'pending'));
    const r = await runner.execute(e);
    ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id);
    return r;
  };
  const rows = () => readFileSync(rpcLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Row);
  const calls = () => readFileSync(notesLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { tool: string; args: unknown });
  const events = (ticketId: string) => (ledger.db.prepare("SELECT e.payload FROM worker_events e JOIN assignments a ON a.id=e.assignment_id WHERE a.ticket_id=? AND e.kind='external_tool' ORDER BY e.id").all(ticketId) as { payload: string }[]).map((r) => JSON.parse(r.payload) as Record<string, unknown>);
  const cards = (ticketId: string) => ledger.db.prepare("SELECT id,status,detail,executed_at FROM approvals WHERE ticket_id=? AND action='worker_permission' ORDER BY rowid").all(ticketId) as { id: string; status: string; detail: string; executed_at: string | null }[];
  return { d, hub, ledger, tickets, runner, dispatch, dispatchTool, listed, listTools, run, rows, calls, events, cards };
}

describe('派工给外部工具，工人经桥调用', () => {
  it.skipIf(!platform.info.can.sandbox)('白名单内的照调，白名单外的被拒，往外发的出卡；批了由元代调一次，原单接着做完', async () => {
    const f = await fixture();
    const r = await f.dispatch({ title: '整理笔记', goal: '搜周报并发给小王', tools: ['notes.search_notes', 'notes.send_message'] });
    expect(r).toMatchObject({ ok: true, tools: ['notes.search_notes', 'notes.send_message'] });
    expect(r.text).toContain('给了外部工具：notes.search_notes、notes.send_message');
    expect(f.tickets.view(r.ticket_id)?.tools).toEqual(['notes.search_notes', 'notes.send_message']);

    await f.run('start_assignment');
    await waitFor(() => f.tickets.get(r.ticket_id)?.status === 'waiting_user', 15000);

    const session = present(f.rows().find((x) => x.method === 'session/new'));
    expect(session.params?.mcpServers).toEqual([{ name: 'yuan', command: process.execPath, args: [WORKER_MCP_BRIDGE], env: [{ name: 'YUAN_MCP_SOCKET', value: join(realpathSync(ticketTmpPath(r.ticket_id)), 'tools.sock') }, { name: 'YUAN_MCP_TOKEN', value: expect.any(String) }] }]);
    const prompt = JSON.stringify(present(f.rows().find((x) => x.method === 'session/prompt')).params);
    expect(prompt).toContain('这张票给了外部工具（MCP 服务 yuan 下的 notes.search_notes、notes.send_message）');
    // 工人问 mcp__yuan__ 工具的权限，本票开了口就放行。
    expect(f.rows().find((x) => x.id === 904 && x.result)?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } });

    const texts = present(f.rows().find((x) => x.kind === 'tool_results')).texts;
    expect(texts).toEqual(['notes__search_notes => search_notes: {"q":"周报"}', 'notes__create_note => 这张票没给这个工具', expect.stringContaining('notes__send_message => 这一步要主人点头')]);
    expect(f.calls()).toEqual([{ tool: 'search_notes', args: { q: '周报' } }]);
    expect(f.events(r.ticket_id).map((e) => e.outcome)).toEqual(['ok', 'not_granted', 'needs_approval']);
    const card = present(f.cards(r.ticket_id)[0]);
    expect(f.cards(r.ticket_id)).toHaveLength(1);
    expect(card.status).toBe('pending');
    expect(JSON.parse(card.detail)).toMatchObject({ action: EXTERNAL_TOOL_ACTION, category: 'external_send', tool: 'notes.send_message', args: { to: '小王', text: '周报发你了' } });

    registerApprovalExecutor(EXTERNAL_TOOL_ACTION, externalToolExecutor(() => f.hub));
    expect(decideApproval(f.ledger, card.id, 'approve', 'test')).toEqual({ ok: true, ticketId: r.ticket_id });
    await f.run('execute_approval');
    expect(f.calls()).toEqual([{ tool: 'search_notes', args: { q: '周报' } }, { tool: 'send_message', args: { to: '小王', text: '周报发你了' } }]);
    expect(present(f.cards(r.ticket_id)[0]).executed_at).not.toBeNull();
    // 做完这一次不替工人收工：在原单叫他带着结果接着做。
    expect(f.tickets.get(r.ticket_id)?.status).not.toBe('ended');
    await f.run('send_steer');
    await f.run('resume');
    await waitFor(() => f.tickets.get(r.ticket_id)?.status === 'ended', 15000);
    expect(f.tickets.get(r.ticket_id)).toMatchObject({ status: 'ended', outcome: 'done' });
    expect(f.calls()).toHaveLength(2);
    // 代执行成功的动作进工人回报，元不会照工人的「不知道发没发」去补点。
    const report = f.ledger.db.prepare("SELECT body FROM inbound WHERE ticket_id=? AND source='worker' ORDER BY rowid DESC LIMIT 1").get(r.ticket_id) as { body: string };
    expect((JSON.parse(report.body) as { executed_actions: string[] }).executed_actions).toContain('notes.send_message');
  });

  it('主人明说过可以往外发（floor_allowed）：往外发的工具直接执行，不出卡，票正常结束', async () => {
    const f = await fixture();
    const r = await f.dispatch({ title: '发周报', goal: '发给小王', tools: ['notes.send_message'] });
    f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.floor_allowed',json('[\"external_send\"]')) WHERE id=?").run(r.ticket_id);
    await f.run('start_assignment');
    await waitFor(() => f.tickets.get(r.ticket_id)?.status === 'ended', 15000);
    expect(f.calls().map((c) => c.tool)).toEqual(['send_message']);
    expect(f.cards(r.ticket_id)).toEqual([]);
    expect(f.tickets.get(r.ticket_id)).toMatchObject({ status: 'ended', outcome: 'done' });
  });

  it('拒了不执行；工人收到不许重试的补充，续跑后收尾', async () => {
    const f = await fixture();
    const r = await f.dispatch({ title: '发周报', goal: '发给小王', tools: ['notes'] });
    await f.run('start_assignment');
    await waitFor(() => f.tickets.get(r.ticket_id)?.status === 'waiting_user', 15000);
    // 整台给了，create_note 也在白名单里；只有 send_message 要批。
    expect(f.events(r.ticket_id).map((e) => e.outcome)).toEqual(['ok', 'ok', 'needs_approval']);
    const card = present(f.cards(r.ticket_id)[0]);

    expect(decideApproval(f.ledger, card.id, 'reject', 'test')).toEqual({ ok: true, ticketId: r.ticket_id });
    await f.run('reject_permission');
    expect(f.calls().map((c) => c.tool)).toEqual(['search_notes', 'create_note']);
    expect(f.ledger.db.prepare('SELECT text FROM steers').get()).toEqual({ text: '不允许：用 notes.send_message，主人拒绝了。不要重试或绕过，继续做其他部分并如实汇报' });

    await f.run('send_steer');
    await f.run('resume');
    await waitFor(() => f.tickets.get(r.ticket_id)?.status === 'ended', 15000);
    expect(f.calls().map((c) => c.tool)).toEqual(['search_notes', 'create_note']);
    expect(f.cards(r.ticket_id).map((c) => c.status)).toEqual(['denied']);
  });

  it.each([
    ['browser', true],
    ['notes', false],
  ])('派工给了 %s：任务书里带不带选路提示 = %s', async (tool, route) => {
    const f = await fixture();
    const r = await f.dispatch({ title: '传东西', goal: '看看', tools: [tool] });
    expect(r.ok).toBe(true);
    await f.run('start_assignment');
    await waitFor(() => f.rows().some((x) => x.method === 'session/prompt'), 15000);
    const prompt = JSON.stringify(present(f.rows().find((x) => x.method === 'session/prompt')).params);
    expect(prompt).toContain('这张票给了外部工具');
    expect(prompt.includes('有官方命令行或接口能做的先用它')).toBe(route);
    await waitFor(() => ['ended', 'waiting_user'].includes(f.tickets.get(r.ticket_id)?.status ?? ''), 15000);
  });

  it.skipIf(!platform.info.can.sandbox)('派工没给工具：不开口，工人那头没有 MCP 服务，问 mcp__yuan__ 被拒', async () => {
    const f = await fixture();
    const r = await f.dispatch({ title: '写笔记', goal: '只在目录里写' });
    expect(r).not.toHaveProperty('tools');
    await f.run('start_assignment');
    await waitFor(() => f.tickets.get(r.ticket_id)?.status === 'ended', 15000);
    expect(present(f.rows().find((x) => x.method === 'session/new')).params?.mcpServers).toEqual([]);
    expect(f.rows().find((x) => x.id === 904 && x.result)?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'reject' } });
    expect(present(f.rows().find((x) => x.kind === 'tool_results')).texts).toEqual([]);
    expect(f.calls()).toEqual([]);
  });

  it('dispatch_task：tools 参数一直在、有外部工具才列服务名，全名和要批的在 list_worker_tools；点了不存在的工具不派', async () => {
    const f = await fixture();
    const params = (withCatalog: boolean) => (f.dispatchTool(withCatalog).parameters as { properties: Record<string, unknown> }).properties;
    expect(f.listed(false)).toBeNull();
    expect(params(false)).toHaveProperty('tools');
    // 每轮只带服务名。
    expect(f.listed()).toContain('notes');
    expect(f.listed()).toContain('list_worker_tools');
    expect(f.listed()).not.toContain('send_message');
    const full = present((await f.listTools()).content[0]);
    expect(full).toMatchObject({ type: 'text', text: expect.stringContaining('- notes：') });
    expect(full).toMatchObject({ text: expect.stringContaining('send_message★') });
    expect(params(true)).toEqual(params(false));
    expect(await f.dispatch({ title: 'x', goal: 'y', tools: ['notes.nope', 'calendar'] })).toMatchObject({ ok: false, code: 'tool_unknown', reason: '没有这些外部工具：notes.nope、calendar' });
    expect(f.ledger.db.prepare('SELECT COUNT(*) AS n FROM tickets').get()).toEqual({ n: 0 });
  });

  it('每轮给元的外部工具清单：同一家连着两个账号时写明是哪个、分不清先问，只有一个时不写', async () => {
    const f = await fixture();
    const s = await googleAccounts(cleanups);
    const c = await s.boot();
    const listed = () => present(dispatchBlocks({ ledger: f.ledger, workers: testWorkers({}), status: { env: {}, apiModels: () => [] }, externalTools: () => c.hub.catalog() }).find((b) => b.name === '外部工具')).text;
    await s.signIn(c, 'google', 'a');
    expect(listed()).toContain('gmail');
    expect(listed()).not.toMatch(/a@x\.com|先问/);
    await s.signIn(c, 'google-2', 'b');
    expect(listed()).toContain('gmail（账号 a@x.com）');
    expect(listed()).toContain('gmail-2（账号 b@x.com）');
    expect(listed()).toContain('分不清就先问他用哪个');
  });
});

describe('工具口的边界判定', () => {
  const init = (tools: string[], servers: string[]) => ({ type: 'system', subtype: 'init', permissionMode: 'default', tools, mcp_servers: servers.map((name) => ({ name, status: 'connected' })), model: 'm' });
  it('init：开了口只认 yuan 一台、外部工具都在 mcp__yuan__ 下；没开口一台都不许有', () => {
    expect(validInit(init([...WORKER_TOOLS, 'mcp__yuan__notes__search_notes'], ['yuan']), 'm', true)).toBe(true);
    expect(validInit(init([...WORKER_TOOLS], ['yuan']), 'm', true)).toBe(true);
    expect(validInit(init([...WORKER_TOOLS, 'mcp__other__x'], ['yuan']), 'm', true)).toBe(false);
    expect(validInit(init([...WORKER_TOOLS], ['yuan', 'other']), 'm', true)).toBe(false);
    expect(validInit(init([...WORKER_TOOLS], ['notes']), 'm', true)).toBe(false);
    expect(validInit(init([...WORKER_TOOLS], ['yuan']), 'm')).toBe(false);
    expect(validInit(init([...WORKER_TOOLS, 'mcp__yuan__notes__search_notes'], []), 'm')).toBe(false);
  });
  it('权限：mcp__yuan__ 开了口放行，没开口拒；两种票一样', () => {
    const req = { toolCall: { name: 'mcp__yuan__notes__send_message', rawInput: { to: '小王' } } };
    expect(permissionPolicy(req, '/tmp', [], 'strict', true)).toEqual({ allow: true, reason: '本票给的外部工具' });
    expect(permissionPolicy(req, '/tmp', [], 'strict')).toEqual({ allow: false, reason: '这张票没给外部工具' });
    const root = mkdtempSync(join(tmpdir(), 'yuan-wtw-hands-')); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const hands = resolveHands(join(root, 'data'), testConfig(join(root, 'data'), 'http://127.0.0.1:1'), join(root, 'home'));
    expect(plainPermissionPolicy(req, { hands, taskDir: '/tmp/t', tmp: '/tmp/x', externalTools: true })).toEqual({ allow: true, reason: '本票给的外部工具' });
    expect(plainPermissionPolicy(req, { hands, taskDir: '/tmp/t', tmp: '/tmp/x' })).toMatchObject({ allow: false });
  });
  it('Codex：MCP 工具审批归到 mcp__yuan__；开了口沙盒放行本票 socket、读得到桥', () => {
    expect(normalizeCodexPermission({ _meta: { is_mcp_tool_approval: true }, toolCall: { title: 'notes.send_message' } }, '/tmp')).toMatchObject({ toolCall: { name: 'mcp__yuan__codex', rawInput: {} } });
    const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-wtw-cx-'))); cleanups.push(() => rmSync(d, { recursive: true, force: true }));
    const config = buildSandboxConfig({ home: homedir(), dataDir: join(d, 'data'), worktree: join(d, 'w'), tmp: join(d, 'tmp'), branch: 'b', common: join(d, '.git'), admin: join(d, '.git/worktrees/w'), refs: [], otherWorktrees: [] });
    const plain = codexSrtSettings(config, d, join(d, 'home'), codexInstall());
    expect(plain.network).not.toHaveProperty('allowUnixSockets');
    expect(plain.filesystem.allowRead).not.toContain(WORKER_MCP_BRIDGE);
    const port = codexSrtSettings(config, d, join(d, 'home'), codexInstall(), [], { socket: '/tmp/yuan-x/tools.sock', bridge: WORKER_MCP_BRIDGE });
    expect(port.network).toMatchObject({ allowUnixSockets: ['/tmp/yuan-x/tools.sock'] });
    expect(port.filesystem.allowRead).toContain(WORKER_MCP_BRIDGE);
  });
});
