import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CoreEvent, MessagesResponse } from '@yuan/shared';
import { actionLabel } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { readArchive } from '../src/memory/archive.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { reconcile } from '../src/agent/reconcile.ts';
import type { WorkersRegistry } from '../src/workers/registry.ts';
import { git } from '../src/workers/worktree.ts';
import { createHttpApp, StreamHub } from '../src/http/server.ts';
import { startFakeLLM, type FakeStep } from './fakes/fake-llm.ts';
import { boardClient, testConfig, testWorkers } from './helpers.ts';
let dir: string; let repo: string; let ledger: Ledger; let writer: MemoryWriter; let router: Yuan; let fake: Awaited<ReturnType<typeof startFakeLLM>>; let events: CoreEvent[]; let config: ReturnType<typeof testConfig>; let workers: WorkersRegistry;
let client: Awaited<ReturnType<typeof boardClient>>;
const bogus = 'tkt-01JABCDEFGHJKMNPQRSTVWXYZ1'; // 账本里没有的单号。
const wake = vi.fn(); const updated = vi.fn();
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yuan-m21-router-')); fake = { baseUrl: '', requests: [], plan: [], close: async () => {} }; config = testConfig(dir, 'http://127.0.0.1:1'); ledger = new Ledger(dir); writer = new MemoryWriter({ dataDir: dir, deviceId: 'mac', timezone: config.timezone }); events = []; wake.mockClear(); updated.mockClear();
  repo = join(dir, 'repo'); mkdirSync(repo); git(repo, ['init']); git(repo, ['-c','user.name=Fake','-c','user.email=fake@example.invalid','commit','--allow-empty','-m','base']); workers = testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } }); workers.repo_test_commands = { [repo]: 'pnpm test' };
  router = new Yuan({ dataDir: dir, ledger, writer, config, workers, env: { YUAN_TEST_KEY: 'fake-test-key' }, emit: (e) => events.push(e), retryDelaysMs: [0,0,0] });
  const app = createHttpApp({ dataDir: dir, config, ledger, writer, yuan: router, hub: new StreamHub(), port: () => config.http.port });
  client = await boardClient(dir, config.http.port, (url, init) => app.request(url, init));
});
afterEach(async () => { await router.close(); ledger.close(); await fake.close(); rmSync(dir, { recursive: true, force: true }); });
const args = () => ({ title: '测试', goal: '补测试', repo });
function tool(turnId = 'test') { const t = taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer, workers, dataDir: dir, deviceId: 'mac', turnId, threadId: 'thr-main', wake, updated }).find((t) => t.name === 'dispatch_task'); if (!t) throw new Error('no dispatch'); return t; }
async function dispatch(input: object, turnId = 'test') { return (await tool(turnId).execute('call', input)).details as Record<string, unknown>; }
function rows(table: string) { return ledger.db.prepare(`SELECT * FROM ${table}`).all(); }
// 受限环境不能监听端口时，显式 YUAN_TEST_IN_PROCESS=1；仍走真实模型 SDK 的请求序列化与 SSE 解析。
function inProcessFake(): Awaited<ReturnType<typeof startFakeLLM>> {
  const requests: Awaited<ReturnType<typeof startFakeLLM>>['requests'] = []; const plan: FakeStep[] = [];
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init); requests.push({ method: request.method, url: new URL(request.url).pathname, headers: Object.fromEntries(request.headers), body: await request.text() });
    const step = plan.shift() ?? {}; const chunks: string[] = [];
    const write = (delta: object, finish_reason: string | null = null) => chunks.push(`data: ${JSON.stringify({ id: 'fake', object: 'chat.completion.chunk', created: 0, model: 'deepseek-flash', choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    write({ role: 'assistant', content: '' }); for (const content of step.text ?? '本地回复') write({ content });
    for (const [index, call] of (step.toolCalls ?? []).entries()) write({ tool_calls: [{ index, id: call.id ?? `call-${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] });
    write({}, step.toolCalls?.length ? 'tool_calls' : 'stop'); chunks.push('data: [DONE]\n\n');
    return new Response(chunks.join(''), { headers: { 'content-type': 'text/event-stream' } });
  });
  return { baseUrl: 'http://fake-llm.invalid', requests, plan, close: async () => { fetch.mockRestore(); } };
}
async function connectFake() { if (!fake.baseUrl) { fake = process.env.YUAN_TEST_IN_PROCESS === '1' ? inProcessFake() : await startFakeLLM(); const provider = config.providers.local; if (!provider) throw new Error('no fake provider'); provider.base_url = fake.baseUrl; } }
async function chat(text: string) { await connectFake(); const user = writer.user('测试请求'); ledger.recordUser(user); fake.plan.push({ text }); router.kick(); await router.settled(); return user; }
async function messages(limit?: number) { const response = await client(`/api/messages${limit ? `?limit=${limit}` : ''}`); expect(response.status).toBe(200); return await response.json() as MessagesResponse; }
function seed(op = 'dispatch:previous:1') { return new Tickets(ledger).dispatch(op, { ...args(), worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac' }); }
function summaries(op?: string) { return readArchive(dir, 'mac').filter((e) => e.type === 'tool_summary' && (!op || e.op_id === op)); }
it('D45 dispatch_task description says dispatch decides before 元 speaks', () => {
  expect(tool().description).toContain('能不能派由代码预检判定，先调再说，返回拒绝时只转述原因');
});
it('dispatch JSON schema declares arrays and leaves action validation to precheck', () => {
  expect(tool().parameters).toMatchObject({ properties: { paths: { type: 'array', items: { type: 'string' } }, actions: { type: 'array', items: { type: 'string' } } } });
  expect(JSON.stringify(tool().parameters)).toContain('core_port'); expect(JSON.stringify(tool().parameters)).not.toContain('"enum"');
});
it.each([
  ['path is not a repo root', 'repo_rejected', () => ({ repo: dir })],
  ['repo not git root', 'repo_rejected', () => { const sub = join(repo, 'sub'); mkdirSync(sub); return { repo: sub }; }],
  ['unknown worker', 'worker_unknown', () => ({ worker: 'missing', repo: '/does-not-exist' })],
  ['relative escape', 'path_outside_repo', () => ({ paths: ['../x'] })],
  ['absolute escape', 'path_outside_repo', () => ({ paths: [join(dir, 'x')] })],
  ['existing symlink escape', 'path_outside_repo', () => { symlinkSync(dir, join(repo, 'escape')); return { paths: ['escape/config/workers.yaml'] }; }],
  ['symlink escape with missing tail', 'path_outside_repo', () => { symlinkSync(dir, join(repo, 'escape')); return { paths: ['escape/missing/new.ts'] }; }],
  ['protected git config', 'path_protected', () => ({ paths: ['.git/config'] })],
  ['protected claude', 'path_protected', () => ({ paths: ['.claude/settings.json'] })],
  ['protected mcp', 'path_protected', () => ({ paths: ['.mcp.json'] })],
  ['protected symlink target', 'path_protected', () => { symlinkSync(join(repo, '.git'), join(repo, 'alias')); return { paths: ['alias/config'] }; }],
  ['unknown action', 'action_unknown', () => ({ actions: ['invented'] })],
  ['credentials', 'action_forbidden', () => ({ actions: ['credentials'] })],
  ['rewrite_memory', 'action_forbidden', () => ({ actions: ['rewrite_memory'] })],
] as const)('%s returns deterministic rejection without ticket/effect/wake', async (_name, code, input) => {
  const value = await dispatch({ ...args(), ...input() }); expect(value).toMatchObject({ ok: false, code, reason: expect.any(String) });
  expect(rows('tickets')).toEqual([]); expect(rows('effects')).toEqual([]); expect(wake).not.toHaveBeenCalled(); expect(updated).not.toHaveBeenCalled();
  expect(summaries()).toHaveLength(1); expect(JSON.parse(summaries()[0]?.text ?? '{}')).toMatchObject({ tool: 'dispatch_task', ...value });
  if (code === 'action_forbidden') { const action = (input() as { actions: string[] }).actions[0] ?? ''; expect(value.reason).toContain(actionLabel(action)); expect(value.reason).not.toContain(action); }
});
it.each([{ ...{ title: 'x', goal: 'g', repo: '' } }, { title: '' }, { paths: 'bad' }, { actions: [1] }, { extra: true }])('invalid args resolve with invalid_args: %j', async (input) => {
  const value = await dispatch({ ...args(), ...input }); expect(value).toMatchObject({ ok: false, code: 'invalid_args', reason: expect.any(String) }); expect(rows('effects')).toEqual([]); expect(rows('tickets')).toEqual([]); expect(summaries()).toHaveLength(1);
});
it('precheck returns canonical paths for existing and prospective files and keeps action declarations', async () => {
  const { precheck } = await import('../src/policy/precheck.ts');
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
  const result = precheck({ ...args(), worker: 'claude-code', paths: ['.gitignore', 'new/deep/file.ts'], actions: ['test', 'push', 'test'] }, workers);
  expect(result).toEqual({ completion: ['new_commit','clean_tree','tests_prove'], ok: true, repo: realpathSync(repo), paths: [join(realpathSync(repo), '.gitignore'), join(realpathSync(repo), 'new/deep/file.ts')], actions: ['test', 'push', 'test'], needsApproval: ['push'] });
  expect(rows('effects')).toEqual([]);
});
it('push is accepted, mandate preserves runtime policy and declarations; replay reads saved approval/state', async () => {
  const value = await dispatch({ ...args(), paths: ['new/file.ts'], actions: ['test', 'push'] });
  expect(value).toMatchObject({ ok: true, ticket_id: expect.any(String), status: 'open', needs_approval: ['push'] }); expect(value.text).toContain('现在只能拒绝，批准还没开放'); expect(value.text).toContain('要等你处理：推送代码'); expect(value.text).not.toMatch(/push|M3|M5/);
  const tickets = new Tickets(ledger); const id = value.ticket_id as string;
  expect(JSON.parse(tickets.get(id)?.mandate ?? '{}')).toEqual({ src_event_ids: [], completion: ['new_commit','clean_tree','tests_prove'], repo: realpathSync(repo), allowed: ['worktree_read_write','test','local_commit'], forbidden: ['push','merge','publish','external_send','credentials'], paths: [join(realpathSync(repo), 'new/file.ts')], declared_actions: ['test','push'], needs_approval: ['push'] });
  ledger.db.prepare("UPDATE tickets SET status='running' WHERE id=?").run(id);
  expect(await dispatch({ ...args(), paths: ['new/file.ts'], actions: ['test', 'push'] })).toMatchObject({ ok: true, ticket_id: id, status: 'running', needs_approval: ['push'] }); expect(rows('tickets')).toHaveLength(1); expect(rows('effects')).toHaveLength(1); expect(summaries()).toHaveLength(1);
});
it('default mandate arrays are empty, permitted actions have no approvals', async () => {
  const ticket = seed(); expect(JSON.parse(ticket.mandate)).toMatchObject({ paths: [], declared_actions: [], needs_approval: [] });
  // 账本里已经有一张同仓库的，说明看过、另派。
  expect(await dispatch({ ...args(), paths: ['.'], actions: ['worktree_read_write','test','local_commit'], apart_from: [ticket.id] })).toMatchObject({ ok: true, needs_approval: [], worker: 'claude-code', text: '任务已记下，派给 claude-code' });
});
it('all ask-first categories pass with approval notices', async () => {
  const actions = ['push','merge','publish','deploy','external_send','spend']; expect(await dispatch({ ...args(), actions })).toMatchObject({ ok: true, needs_approval: actions });
});
it('rejection reason reaches second model request and later context', async () => {
  await connectFake(); fake.plan.push({ text: '', toolCalls: [{ name: 'dispatch_task', arguments: { ...args(), actions: ['credentials'] } }] }, { text: '不能派：禁止访问凭据。' });
  ledger.recordUser(writer.user('请派工')); router.kick(); await router.settled(); expect(fake.requests[1]?.body).toContain('action_forbidden'); expect(fake.requests[1]?.body).toContain('credentials');
  expect(rows('tickets')).toEqual([]); expect(rows('effects')).toEqual([]); expect(summaries()).toHaveLength(1); await chat('收到'); expect(fake.requests.at(-1)?.body).toContain('action_forbidden');
});
it('successful dispatch has receipt even without a textual ref, API uses live ledger state and is read-only', async () => {
  await connectFake(); const seeded = seed(); fake.plan.push({ text: '', toolCalls: [{ name: 'dispatch_task', arguments: { ...args(), apart_from: [seeded.id] } }] }, { text: '任务已记下。' });
  const user = writer.user('派工'); ledger.recordUser(user); router.kick(); await router.settled();
  const effect = ledger.db.prepare("SELECT payload FROM effects WHERE kind='start_assignment' AND substr(op_id,1,?)=?").get(`dispatch:turn-${user.event_id}:`.length, `dispatch:turn-${user.event_id}:`) as { payload: string }; const id = (JSON.parse(effect.payload) as { ticketId: string }).ticketId;
  ledger.db.prepare('UPDATE board_sessions SET last_seen=NULL').run();
  const before = ledger.db.prepare('SELECT total_changes() AS n').get() as { n: number }; const body = await messages(); const assistant = body.messages.find((e) => e.type === 'assistant_message');
  expect(body.notes).toEqual({ [assistant?.event_id ?? '']: [{ kind: 'dispatch_receipt', ticket_id: id, status_text: '任务已记下', ticket_status: 'open' }] });
  // 只允许会话 last_seen 从空值更新一次，其余账本不能发生写入。
  expect(ledger.db.prepare('SELECT last_seen FROM board_sessions').all()).toEqual([{ last_seen: expect.any(String) }]);
  expect(ledger.db.prepare('SELECT total_changes() AS n').get()).toEqual({ n: before.n + 1 });
  ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done' WHERE id=?").run(id); ledger.db.prepare("UPDATE assignments SET status='completed' WHERE ticket_id=?").run(id);
  ledger.db.prepare('UPDATE board_sessions SET last_seen=NULL').run();
  const liveBefore = ledger.db.prepare('SELECT total_changes() AS n').get() as { n: number }; const live = await messages(); expect(live.notes[assistant?.event_id ?? '']?.[0]).toMatchObject({ status_text: '已确认完成', ticket_status: 'ended' }); expect(ledger.db.prepare('SELECT last_seen FROM board_sessions').all()).toEqual([{ last_seen: expect.any(String) }]); expect(ledger.db.prepare('SELECT total_changes() AS n').get()).toEqual({ n: liveBefore.n + 1 });
  writer.user('截断旧消息'); expect((await messages(1)).notes).toEqual({});
});
it('previous dispatch does not become a receipt and ordinary replies have empty notes', async () => { seed(); await chat('收到'); expect((await messages()).notes).toEqual({}); expect(rows('reply_notes')).toEqual([]); });
it('effect turn matching uses literal prefix, not SQL LIKE wildcards', async () => {
  const { dispatchReceipts } = await import('../src/ledger/receipts.ts'); seed('dispatch:turn-aXb:1'); const ticket = seed('dispatch:turn-a_b:1');
  expect(dispatchReceipts(ledger, 'turn-a_b')).toEqual([{ kind: 'dispatch_receipt', ticket_ref: ticket.id }]);
});
it('notes and replies roll back together on insertion failure, INSERT OR IGNORE is idempotent', async () => {
  const user = writer.user('崩溃'); ledger.recordUser(user); const event = writer.assistant(bogus, `turn-${user.event_id}`, [user.event_id]);
  ledger.db.exec("CREATE TRIGGER fail_note BEFORE INSERT ON reply_notes BEGIN SELECT RAISE(ABORT, 'test crash'); END");
  expect(() => ledger.publish(event, [{ kind: 'dispatch_receipt', ticket_ref: bogus }])).toThrow('test crash'); expect(rows('replies')).toEqual([]); expect(ledger.pending()).toHaveLength(1);
  ledger.db.exec('DROP TRIGGER fail_note'); ledger.publish(event, [{ kind: 'dispatch_receipt', ticket_ref: bogus }]); ledger.publish(event, [{ kind: 'dispatch_receipt', ticket_ref: bogus }]); expect(rows('reply_notes')).toHaveLength(1); expect(rows('replies')).toHaveLength(1);
});
it('startup recovery after archive write also recovers the dispatch receipt, once', () => {
  const user = writer.user('崩溃'); ledger.recordUser(user); const ticket = seed(`dispatch:turn-${user.event_id}:1`); writer.assistant('任务已记下。', `turn-${user.event_id}`, [user.event_id]);
  reconcile(dir, 'mac', ledger); reconcile(dir, 'mac', ledger);
  expect(rows('reply_notes')).toEqual([expect.objectContaining({ kind: 'dispatch_receipt', ticket_ref: ticket.id })]); expect(rows('replies')).toHaveLength(1);
});

it('precheck rejection priority and validateRepo reason are stable', async () => {
  const { precheck } = await import('../src/policy/precheck.ts');
  const sandboxed = { ...workers, sandbox: true };
  expect(precheck({ worker: 'claude-code', repo: dir, paths: ['../x'], actions: ['unknown'] }, sandboxed)).toMatchObject({ ok: false, code: 'repo_rejected' });
  // 没有仓库白名单：任意位置的 git 仓库，不管沙盒开关，都能过预检。
  const outside = join(dir, 'outside'); mkdirSync(outside); git(outside, ['init']); git(outside, ['-c', 'user.name=Fake', '-c', 'user.email=fake@example.invalid', 'commit', '--allow-empty', '-m', 'base']);
  expect(workers.sandbox).toBe(false);
  expect(precheck({ worker: 'claude-code', repo: outside }, sandboxed)).toMatchObject({ ok: true });
  expect(precheck({ worker: 'claude-code', repo: outside }, workers)).toMatchObject({ ok: true });
  expect(precheck({ worker: 'claude-code', repo, paths: ['.git/config', '../x'], actions: ['unknown'] }, workers)).toMatchObject({ ok: false, code: 'path_outside_repo' });
  expect(precheck({ worker: 'claude-code', repo, paths: ['.git/config'], actions: ['unknown'] }, workers)).toMatchObject({ ok: false, code: 'path_protected' });
  expect(precheck({ worker: 'claude-code', repo, actions: ['credentials', 'unknown'] }, workers)).toMatchObject({ ok: false, code: 'action_unknown' });
});
it('legal absolute paths and symlinks within repo resolve without creating files', async () => {
  const { precheck } = await import('../src/policy/precheck.ts'); mkdirSync(join(repo, 'src')); symlinkSync(join(repo, 'src'), join(repo, 'alias'));
  expect(precheck({ worker: 'claude-code', repo, paths: [join(repo, 'src'), 'alias/missing.ts'] }, workers)).toMatchObject({ ok: true, paths: [join(realpathSync(repo), 'src'), join(realpathSync(repo), 'src/missing.ts')], actions: [], needsApproval: [] });
});
it('reply replay keeps the published notes even if later effects would add a receipt', async () => {
  const user = await chat(bogus); seed(`dispatch:turn-${user.event_id}:99`); ledger.db.prepare('UPDATE inbound SET processed=0 WHERE id=?').run(user.event_id);
  router.kick(); await router.settled(); expect(fake.requests).toHaveLength(1); expect(rows('reply_notes')).toEqual([]);
});

it.each([
  { label: 'new_commit+clean_tree', completion: ['new_commit','clean_tree'] }, { label: '[]', completion: [] },
])('A5 real dispatch_task cannot drop tests_prove for model completion $label (item 12)', async ({ completion }) => {
  const value = await dispatch({ ...args(), completion }); expect(value).toMatchObject({ ok: true, ticket_id: expect.any(String) });
  const mandate = JSON.parse(presentTicket(value.ticket_id as string).mandate);
  expect(mandate.completion).toEqual(['new_commit','clean_tree','tests_prove']); expect(mandate).not.toHaveProperty('tests_not_run');
});
it.each([
  { label: 'undefined', completion: undefined }, { label: '[]', completion: [] },
  { label: 'new_commit', completion: ['new_commit'] }, { label: 'new_commit+clean_tree', completion: ['new_commit','clean_tree'] },
])('A5 real dispatch_task marks unconfigured Mandate for model completion $label', async ({ completion }) => {
  workers.repo_test_commands = {};
  const value = await dispatch({ ...args(), completion }); expect(value).toMatchObject({ ok: true, ticket_id: expect.any(String) });
  const mandate = JSON.parse(presentTicket(value.ticket_id as string).mandate);
  expect.soft(mandate.completion).toEqual(['new_commit','clean_tree','tests_prove']); expect.soft(mandate).toHaveProperty('tests_not_run','repo_unconfigured');
});
function presentTicket(id: string) { const ticket = new Tickets(ledger).get(id); if (!ticket) throw new Error('派工未写入 Ticket'); return ticket; }


it('dispatch_task 传递仓库豁免原因，拒绝显式 tests_pass', async () => {
  workers.repo_test_exempt = { [repo]: '端口受限' };
  expect(await dispatch({ ...args(), completion: ['tests_pass'] })).toEqual({ ok: false, code: 'tests_exempt', reason: '该 repo 在 workers.yaml 的 repo_test_exempt 显式豁免了测试：端口受限' });
  expect(rows('tickets')).toEqual([]);
  const value = await dispatch(args(),'exempt'); expect(value).toMatchObject({ ok: true });
  expect(JSON.parse(presentTicket(value.ticket_id as string).mandate)).toMatchObject({ completion: ['new_commit','clean_tree'], tests_not_run: 'repo_exempt', tests_not_run_reason: '端口受限' });
});
