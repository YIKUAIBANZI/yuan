// 元的子 agent 经本票工具口拿搜索、读网页和外部工具：真子进程、假模型、本地假搜索后端和假笔记服务。
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dump } from 'js-yaml';
import { afterEach, expect, it } from 'vitest';
import type { Effect } from '@yuan/shared';
import type { KeyedApiModel } from '../src/agent/brain/api-models.ts';
import { clearWebCache } from '../src/agent/hands/web.ts';
import { startMcp } from '../src/agent/mcp.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { initDataDir } from '../src/init.ts';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { AcpAdapter } from '../src/workers/acp-adapter.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { ticketTmpPath } from '../src/workers/sandbox.ts';
import { workerTools } from '../src/workers/yuan-agent/tools.ts';
import { git } from '../src/workers/worktree.ts';
import { startFakeLLM, type FakeStep } from './fakes/fake-llm.ts';
import { present, testConfig, testWorkers, waitFor } from './helpers.ts';

const NOTES = fileURLToPath(new URL('./fakes/fake-notes-mcp.ts', import.meta.url));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { delete process.env.YUAN_BRAVE_KEY; clearWebCache(); for (const c of cleanups.splice(0).reverse()) await c(); });

const PAGE = '<html><body><article><h1>安装说明</h1><p>' + '先装 Node，再跑 pnpm install，最后启动服务。'.repeat(8) + '</p></article></body></html>';
async function fakeWeb() {
  const seen: string[] = [];
  const server = createServer((q, r) => {
    seen.push(q.url ?? '');
    if (q.url?.startsWith('/res/v1/web/search')) { r.setHeader('content-type', 'application/json'); return void r.end(JSON.stringify({ web: { results: [{ title: 'Brave标题', url: 'https://b.example/doc', description: '摘要乙', meta_url: { hostname: 'b.example' } }] } })); }
    if (q.url === '/page') { r.setHeader('content-type', 'text/html; charset=utf-8'); return void r.end(PAGE); }
    r.statusCode = 404; r.end();
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  cleanups.push(() => new Promise<void>((ok) => server.close(() => ok())));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

const tool = (name: string, args: Record<string, unknown>): FakeStep => ({ text: '', toolCalls: [{ name, arguments: args, id: `call-${Math.random().toString(36).slice(2, 8)}` }] });
type Body = { tools?: { function: { name: string } }[]; messages: { role: string; content: unknown }[] };
const body = (raw: string) => JSON.parse(raw) as Body;
const lastResult = (raw: string) => JSON.stringify(body(raw).messages.filter((m) => m.role === 'tool').at(-1)?.content);
const toolNames = (raw: string) => (body(raw).tools ?? []).map((t) => t.function.name);

async function setup(steps: FakeStep[], o: { strict?: boolean } = {}) {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-sat-'))); initDataDir(d);
  const web = await fakeWeb();
  const config = testConfig(d, 'http://127.0.0.1:1');
  config.search.brave.base_url = web.base; config.search.tavily.base_url = web.base; config.search.deepseek.base_url = web.base;
  const notesLog = join(d, 'calls.jsonl'); writeFileSync(notesLog, '');
  writeFileSync(join(d, 'config/mcp.yaml'), dump({ servers: { notes: { command: process.execPath, args: [NOTES], env: { FAKE_NOTES_LOG: notesLog } } } }));
  const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir: d, env: { PATH: process.env.PATH, HOME: d }, log: () => undefined, approve: async () => ({ allow: false, reason: '' }) });
  const llm = await startFakeLLM(); llm.plan.push(...steps);
  const model: KeyedApiModel = { id: 'api-a', label: 'fake', apiKey: 'sk-test', spec: { provider: 'api-a', api: 'openai-completions', baseUrl: `${llm.baseUrl}/v1`, model: 'fake-model' } };
  const repo = join(d, 'repo'); mkdirSync(repo); git(repo, ['init']); git(repo, ['-c', 'user.name=F', '-c', 'user.email=f@localhost', 'commit', '--allow-empty', '-m', 'base']);
  const ledger = new Ledger(d); const tickets = new Tickets(ledger);
  const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const workers = testWorkers({ subagent: { adapter: 'yuan-agent', executable: 'bundled', model: null } }, { strict_dirs: o.strict ? [repo] : [] });
  const runner = new WorkerRunner({ ledger, dataDir: d, workers, env: { PATH: process.env.PATH, HOME: d }, config, externalTools: () => hub, emit: () => {}, wakeEffects: () => {}, wakeRouter: () => {}, confirmExit: () => true,
    adapter: { start: (input) => new AcpAdapter({ env: { PATH: process.env.PATH, HOME: d }, dataDir: d, apiModel: async () => model, startupTimeoutMs: 30000 }).start(input) } });
  const ids: string[] = [];
  cleanups.push(async () => { await runner.close(); await hub.close(); await llm.close(); ledger.close(); for (const id of ids) rmSync(ticketTmpPath(id), { recursive: true, force: true }); rmSync(d, { recursive: true, force: true }); });

  const dispatch = async (args: Record<string, unknown>) => {
    const tools = taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer, workers, dataDir: d, deviceId: 'mac', turnId: 'turn-1', threadId: 'thr-main', wake() {}, updated() {}, externalTools: () => hub.catalog() });
    const r = (await present(tools.find((t) => t.name === 'dispatch_task')).execute('call', { worker: 'subagent', ...args })).details as { ok: boolean; ticket_id: string; text: string };
    expect(r.ok, r.text).toBe(true);
    ids.push(r.ticket_id);
    const e = present((ledger.db.prepare('SELECT * FROM effects ORDER BY rowid').all() as Effect[]).find((x) => x.kind === 'start_assignment' && x.status === 'pending'));
    await runner.execute(e); ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id);
    // 只看这一轮；仓库票没提交时 core 会再排一轮，不在这里的范围。
    const assignment = () => present(ledger.db.prepare('SELECT id,status,error FROM assignments WHERE ticket_id=? ORDER BY rowid').get(r.ticket_id) as { id: string; status: string; error: string | null } | undefined);
    await waitFor(() => !['queued', 'starting', 'running', 'stop_requested'].includes(assignment().status), 60000);
    const a = assignment();
    expect(a.status, a.error ?? '').toBe('completed');
    const events = (kind: string) => (ledger.db.prepare('SELECT payload FROM worker_events WHERE assignment_id=? AND kind=? ORDER BY id').all(a.id, kind) as { payload: string }[]).map((x) => JSON.parse(x.payload) as Record<string, unknown>);
    return { ticketId: r.ticket_id, events };
  };
  const calls = () => readFileSync(notesLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { tool: string; args: unknown });
  const cards = (ticketId: string) => ledger.db.prepare("SELECT status,detail FROM approvals WHERE ticket_id=? AND action='worker_permission' ORDER BY rowid").all(ticketId) as { status: string; detail: string }[];
  return { web, llm, repo, tickets, dispatch, calls, cards };
}

it('读网页：没给外部工具也有搜索和读网页；页面正文到了模型的下一次请求，事件流里有这次调用', async () => {
  const f = await setup([]);
  const url = `${f.web.base}/page`;
  f.llm.plan.push(tool('WebFetch', { url }), { text: '读完了，来源见链接。' });
  const { events } = await f.dispatch({ title: '查安装步骤', goal: '读安装说明' });

  const first = present(f.llm.requests[0]).body;
  expect(toolNames(first)).toEqual(expect.arrayContaining(['WebSearch', 'WebFetch']));
  expect(toolNames(first).filter((n) => n.startsWith('mcp__'))).toEqual([]);
  expect(lastResult(present(f.llm.requests[1]).body)).toContain('先装 Node，再跑 pnpm install');
  expect(f.web.seen).toEqual(['/page']);
  expect(events('tool_call')).toEqual(expect.arrayContaining([expect.objectContaining({ title: `读网页 ${url}` })]));
  expect(events('external_tool')).toEqual([]);
}, 90000);

it('搜索：结果到了模型；没配 key 时模型拿到让 Banz 配 key 的话，这一轮照样收尾', async () => {
  process.env.YUAN_BRAVE_KEY = 'k-brave';
  const f = await setup([tool('WebSearch', { query: '元 安装' }), { text: '查到了。' }]);
  await f.dispatch({ title: '搜一下', goal: '搜安装文档' });
  expect(lastResult(present(f.llm.requests[1]).body)).toContain('Brave标题');
  expect(f.web.seen.filter((p) => p.startsWith('/res/v1/web/search'))).toHaveLength(1);

  delete process.env.YUAN_BRAVE_KEY; clearWebCache();
  const g = await setup([tool('WebSearch', { query: '元 安装' }), { text: '没法搜，已说明。' }]);
  await g.dispatch({ title: '再搜一下', goal: '搜安装文档' });
  expect(lastResult(present(g.llm.requests[1]).body)).toContain('没配搜索 key');
  expect(g.web.seen).toEqual([]);
}, 120000);

it('strict 档的仓库：搜索和读网页被 core 拒，模型看到被拒，口子上一次都没执行', async () => {
  process.env.YUAN_BRAVE_KEY = 'k-brave';
  const f = await setup([], { strict: true });
  f.llm.plan.push(tool('WebSearch', { query: '元' }), tool('WebFetch', { url: `${f.web.base}/page` }), { text: '联不了网，如实汇报。' });
  const { events } = await f.dispatch({ title: '改代码', goal: '查资料再改', repo: f.repo });
  expect(lastResult(present(f.llm.requests[1]).body)).toContain('core 拒了这一次');
  expect(lastResult(present(f.llm.requests[2]).body)).toContain('core 拒了这一次');
  expect(events('permission_denied').map((e) => e.reason)).toEqual(['strict 档不联网', 'strict 档不联网']);
  expect(f.web.seen).toEqual([]);
}, 90000);

it('外部工具：白名单里的照调并记账，白名单外的不在清单上、硬调被拒，往外发的出卡、模型拿到要 Banz 点头', async () => {
  const f = await setup([
    tool('mcp__yuan__notes__search_notes', { q: '周报' }),
    tool('mcp__yuan__notes__create_note', { title: '偷偷建' }),
    tool('mcp__yuan__notes__send_message', { to: '小王', text: '周报发你了' }),
    { text: '搜到了，发送在等批准。' },
  ]);
  const { ticketId, events } = await f.dispatch({ title: '整理笔记', goal: '搜周报并发给小王', tools: ['notes.search_notes', 'notes.send_message'] });

  const names = toolNames(present(f.llm.requests[0]).body);
  expect(names).toEqual(expect.arrayContaining(['WebSearch', 'WebFetch', 'mcp__yuan__notes__search_notes', 'mcp__yuan__notes__send_message']));
  expect(names).not.toContain('mcp__yuan__notes__create_note');
  expect(lastResult(present(f.llm.requests[1]).body)).toContain('search_notes: {\\"q\\":\\"周报\\"}');
  expect(lastResult(present(f.llm.requests[2]).body)).toContain('not found');
  expect(lastResult(present(f.llm.requests[3]).body)).toContain('这一步要主人点头');
  expect(f.calls()).toEqual([{ tool: 'search_notes', args: { q: '周报' } }]);
  expect(events('external_tool').map((e) => [e.tool, e.outcome])).toEqual([['notes.search_notes', 'ok'], ['notes.send_message', 'needs_approval']]);
  expect(events('tool_call').map((e) => e.title)).toEqual(expect.arrayContaining(['notes.search_notes', 'notes.send_message']));
  const cards = f.cards(ticketId);
  expect(cards.map((c) => c.status)).toEqual(['pending']);
  expect(JSON.parse(present(cards[0]).detail)).toMatchObject({ action: 'external_tool', tool: 'notes.send_message', args: { to: '小王', text: '周报发你了' } });
}, 90000);

it('命令超时：接了 tail 也交回已有的输出，后面的命令不再跑', async () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-sat-'))); cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  const shell = { settings: '', env: process.env, groups: new Set<number>() };
  const bash = workerTools(d, shell).find((t) => t.name === 'Bash');
  const run = bash?.execute('1', { command: "(echo 第一条过了; exec sleep 60) 2>&1 | tail -40; touch after", timeout: 1 });
  await expect(run).rejects.toThrow(/第一条过了[\s\S]*timed out after 1 seconds/);
  expect(existsSync(join(d, 'after'))).toBe(false);
  expect(shell.groups.size).toBe(0);
});
