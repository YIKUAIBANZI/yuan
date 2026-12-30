import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Effect, WorkerResult, WorkerStart } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { git } from '../src/workers/worktree.ts';
import { ticketTmpPath } from '../src/workers/sandbox.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { initDataDir } from '../src/init.ts';
import { stageReports } from '../src/ledger/reports.ts';
import { resultCard } from '../src/ui/result-card.ts';
import type { AcceptanceCheck, VerifyReport } from '../src/verify/index.ts';
import type { runSandboxedTest } from '../src/workers/srt.ts';
import { levelFloors } from '../src/workers/verify-level.ts';
import { waitFor, present, testConfig, testWorkers } from './helpers.ts';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
const commit = (cwd: string, msg = 'work') => { git(cwd, ['add', '-A']); git(cwd, ['-c', 'user.name=Fake', '-c', 'user.email=fake@localhost', 'commit', '--allow-empty', '-m', msg]); };
const pass = { result: 'pass' as const, exitCode: 0, outputTail: 'ok' };

// 仓库测试命令 'fake test' 总是过；验收命令的结果由 acceptanceRun 决定。
function fixture(opts: { acceptance?: AcceptanceCheck[]; allowTestEdits?: boolean; judge?: { fits: boolean; reason: string }; acceptanceRun?: () => Awaited<ReturnType<typeof runSandboxedTest>> } = {}) {
  const d = mkdtempSync(join(tmpdir(), 'yuan-verify-')); initDataDir(d); const repo = join(d, 'repo'); mkdirSync(join(repo, 'test'), { recursive: true }); git(repo, ['init']);
  writeFileSync(join(repo, 'test/a.test.ts'), 'expect(1).toBe(1)\n'); commit(repo, 'base');
  const ledger = new Ledger(d); const tickets = new Tickets(ledger);
  const fake = opts.judge ? startInProcessFakeLLM() : undefined;
  if (fake && opts.judge) fake.plan.push({ text: JSON.stringify(opts.judge) });
  const config = fake ? testConfig(d, fake.baseUrl) : undefined;
  const workers = testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath } });
  workers.repo_test_commands = { [repo]: 'fake test' };
  const inputs: WorkerStart[] = []; const results: ((r: WorkerResult) => void)[] = [];
  const runTest = vi.fn<typeof runSandboxedTest>(async (input) => input.command === 'fake test' ? pass : (opts.acceptanceRun ?? (() => pass))());
  const runner = new WorkerRunner({ ledger, dataDir: d, workers, ...(config && { config }), env: { PATH: process.env.PATH, HOME: d, YUAN_TEST_KEY: 'fake' }, runTest, emit: () => {}, wakeEffects: () => {}, wakeRouter: () => {}, adapter: { start: async (input) => {
    inputs.push(input); input.onSpawn(0, 'fake'); input.onSession('fake-session'); input.onEvent('init_verified', {});
    return { pid: 0, command: 'fake', result: new Promise<WorkerResult>((resolve) => { results.push(resolve); }), cancel: async () => {}, kill: async () => {} };
  } } });
  const ticket = tickets.dispatch('dispatch:verify', { title: 'v', goal: 'goal', repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: ['new_commit', 'clean_tree', 'tests_pass'], acceptance: opts.acceptance, allowTestEdits: opts.allowTestEdits });
  const latest = () => present(tickets.latest(ticket.id));
  const effect = () => ledger.db.prepare('SELECT * FROM effects ORDER BY rowid DESC LIMIT 1').get() as Effect;
  const start = async () => { await runner.execute(effect()); return present(inputs.at(-1)).cwd; };
  const end = async () => { const a = latest(); present(results.at(-1))({ stopReason: 'end_turn', lastMessage: '都做完了，测试全过' }); await waitFor(() => tickets.assignment(a.id).status === 'completed'); };
  const reports = () => (ledger.db.prepare("SELECT payload FROM worker_events WHERE kind='verify' ORDER BY id").all() as { payload: string }[]).map((r) => JSON.parse(r.payload) as VerifyReport);
  const card = () => { const row = ledger.db.prepare("SELECT body FROM inbox_items WHERE id LIKE 'completion:%' ORDER BY rowid DESC LIMIT 1").get() as { body: string } | undefined; return row ? JSON.parse(row.body) as { lines: string[] } : null; };
  const nudges = () => (ledger.db.prepare("SELECT count(*) AS n FROM worker_events WHERE kind='nudge'").get() as { n: number }).n;
  cleanup.push(async () => { await runner.close(); await fake?.close(); rmSync(ticketTmpPath(ticket.id), { recursive: true, force: true }); ledger.close(); rmSync(d, { recursive: true, force: true }); });
  const inbound = () => (ledger.db.prepare("SELECT body FROM inbound WHERE source='worker' AND ticket_id=? ORDER BY rowid DESC LIMIT 1").get(ticket.id) as { body: string }).body;
  return { d, repo, ledger, tickets, workers, ticket, fake, inbound, runTest, start, end, reports, card, nudges, latest };
}

it('验收命令退出 1：自动续跑一次，仍是 1 → waiting_user，卡上写哪条没过', async () => {
  const f = fixture({ acceptance: [{ kind: 'command', cmd: 'node check.js' }], acceptanceRun: () => ({ result: 'fail', exitCode: 1, outputTail: 'red' }) });
  commit(await f.start()); await f.end();
  expect(f.nudges()).toBe(1); expect(f.latest().status).toBe('queued'); expect(f.tickets.get(f.ticket.id)?.status).toBe('running');
  expect(present(f.reports()[0]).verdict).toBe('fail');
  await f.start(); await f.end();
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'waiting_user', outcome: null });
  expect(f.nudges()).toBe(1);
  expect(present(f.card()).lines).toEqual(['没过  命令 node check.js：退出码 1，要求 0']);
  expect(f.runTest.mock.calls.filter(([i]) => i.command === 'node check.js')).toHaveLength(2);
});

it('工人改了基线里已有测试的断言 → 存疑，不续跑，waiting_user，卡上点名那个测试', async () => {
  const f = fixture();
  const cwd = await f.start(); writeFileSync(join(cwd, 'test/a.test.ts'), 'expect(1).toBe(2)\n'); commit(cwd); await f.end();
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'waiting_user', outcome: null });
  expect(f.nudges()).toBe(0);
  expect(present(f.reports()[0])).toMatchObject({ verdict: 'unknown', tamper: ['test/a.test.ts'] });
  expect(present(f.card()).lines).toEqual(['删改了已有测试：test/a.test.ts']);
  expect(resultCard(f.ledger, f.ticket.id)?.not.find((r) => r.id === 'tamper')?.evidence).toBe('test/a.test.ts');
});

it('Banz 允许改测试（allow_test_edits）→ 同样改动算 done', async () => {
  const f = fixture({ allowTestEdits: true });
  const cwd = await f.start(); writeFileSync(join(cwd, 'test/a.test.ts'), 'expect(1).toBe(2)\n'); commit(cwd); await f.end();
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'done' });
  expect(present(f.reports()[0])).toMatchObject({ verdict: 'pass', tamper: [] });
});

it('没给验收的普通任务：照旧 done，验收报告只含完成标准，结果卡逐条列出', async () => {
  const f = fixture();
  const cwd = await f.start(); writeFileSync(join(cwd, 'src.ts'), 'x\n'); commit(cwd); await f.end();
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'done' });
  expect(f.runTest).toHaveBeenCalledTimes(1);
  const report = present(f.reports()[0]);
  expect(report.checks.map((c) => [c.check, c.status])).toEqual([[{ kind: 'criterion', name: 'new_commit' }, 'pass'], [{ kind: 'criterion', name: 'clean_tree' }, 'pass'], [{ kind: 'criterion', name: 'tests_pass' }, 'pass']]);
  expect(f.card()).toBeNull();
  const card = present(resultCard(f.ledger, f.ticket.id));
  expect(card.did.find((r) => r.id === 'verify')).toMatchObject({ text: '验收全过（3 条）', source: '账本 · worker_events（verify）' });
  expect(card.elapsed_ms).toEqual(expect.any(Number));
});

it('dispatch_task：不认识的验收种类直接拒，不派单；合法验收落进票里', async () => {
  const f = fixture();
  const writer = new MemoryWriter({ dataDir: f.d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const tool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger: f.ledger, writer, workers: f.workers, dataDir: f.d, deviceId: 'mac', turnId: 'acc', threadId: 'thr-main', wake: () => {}, updated: () => {} }).find((t) => t.name === 'dispatch_task'));
  const count = () => (f.ledger.db.prepare('SELECT count(*) AS n FROM tickets').get() as { n: number }).n;
  const before = count();
  const bad = (await tool.execute('bad', { title: 't', goal: 'g', repo: f.repo, worker: 'fake', acceptance: [{ kind: 'magic' }] })).details as { ok: boolean; code: string };
  expect(bad).toMatchObject({ ok: false, code: 'invalid_args' }); expect(count()).toBe(before);
  const good = (await tool.execute('good', { title: 't2', goal: 'g2', repo: f.repo, worker: 'fake', acceptance: [{ kind: 'files', exist: ['out/report.md'] }], allow_test_edits: true })).details as { ticket_id: string };
  const row = f.ledger.db.prepare('SELECT acceptance,mandate FROM tickets WHERE id=?').get(good.ticket_id) as { acceptance: string; mandate: string };
  expect(JSON.parse(row.acceptance)).toEqual([{ kind: 'files', exist: ['out/report.md'] }]);
  expect(JSON.parse(row.mandate)).toMatchObject({ allow_test_edits: true });
});

it.each([{ kind: 'screenshot', url: 'http://x', note: 'n' }, { kind: 'judge', rubric: 'r' }])('dispatch_task：验收 $kind 已经不收，不派单', async (check) => {
  const f = fixture();
  const writer = new MemoryWriter({ dataDir: f.d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const tool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger: f.ledger, writer, workers: f.workers, dataDir: f.d, deviceId: 'mac', turnId: 'old', threadId: 'thr-main', wake: () => {}, updated: () => {} }).find((t) => t.name === 'dispatch_task'));
  const count = () => (f.ledger.db.prepare('SELECT count(*) AS n FROM tickets').get() as { n: number }).n;
  const before = count();
  expect((await tool.execute('old', { title: 't', goal: 'g', repo: f.repo, worker: 'fake', acceptance: [check] })).details).toMatchObject({ ok: false, code: 'invalid_args' });
  expect(count()).toBe(before);
});

it('老账本里带截图和 judge 验收的票：读得出，记成 skipped，不拖累完成', async () => {
  const f = fixture({ acceptance: [{ kind: 'screenshot', url: 'http://x', note: 'n' }, { kind: 'judge', rubric: 'r' }] });
  commit(await f.start()); await f.end();
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'done' });
  expect(present(f.reports()[0]).checks.filter((c) => c.status === 'skipped').map((c) => c.check.kind)).toEqual(['screenshot', 'judge']);
  expect(resultCard(f.ledger, f.ticket.id)?.did.find((r) => r.id === 'verify')).toBeDefined();
});

it('有仓库的票交活：交付判官的请求里不带成品正文', async () => {
  const f = fixture({ judge: { fits: true, reason: '' } });
  const sent: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => { sent.push(await new Request(input, init).text()); throw new Error('只看请求'); });
  const cwd = await f.start(); writeFileSync(join(cwd, 'note.md'), '正文在这里\n'); commit(cwd); await f.end();
  await waitFor(() => sent.length > 0);
  expect(sent[0]).toContain('note.md');
  expect(sent[0]).not.toContain('deliverables');
  expect(sent[0]).not.toContain('正文在这里');
});

it('dispatch_task：verify_level 只能填 1–4，落进 mandate 当判级下限；不带仓库的单不能给', async () => {
  const f = fixture();
  const writer = new MemoryWriter({ dataDir: f.d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const tool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger: f.ledger, writer, workers: f.workers, dataDir: f.d, deviceId: 'mac', turnId: 'lvl', threadId: 'thr-main', wake: () => {}, updated: () => {} }).find((t) => t.name === 'dispatch_task'));
  expect((await tool.execute('low', { title: 't', goal: 'g', repo: f.repo, worker: 'fake', verify_level: 0 })).details).toMatchObject({ ok: false, code: 'invalid_args' });
  expect((await tool.execute('plain', { title: 't', goal: 'g', worker: 'fake', verify_level: 3 })).details).toMatchObject({ ok: false, code: 'repo_only' });
  const good = (await tool.execute('good', { title: 't3', goal: 'g3', repo: f.repo, worker: 'fake', verify_level: 4 })).details as { ticket_id: string };
  const row = f.ledger.db.prepare('SELECT mandate FROM tickets WHERE id=?').get(good.ticket_id) as { mandate: string };
  expect(JSON.parse(row.mandate)).toMatchObject({ verify_level: 4 });
  expect(levelFloors(row.mandate)).toContainEqual({ level: 4, why: '派工指定 L4' });
});

const said = (f: ReturnType<typeof fixture>) => { stageReports(f.ledger, Date.now()); return (f.ledger.db.prepare("SELECT body FROM inbound WHERE source='report' ORDER BY rowid DESC LIMIT 1").get() as { body: string } | undefined)?.body ?? ''; };
const editTest = async (f: ReturnType<typeof fixture>) => { const cwd = await f.start(); writeFileSync(join(cwd, 'test/a.test.ts'), 'expect(1).toBe(2)\n'); commit(cwd); await f.end(); };

it('配了模型：元看了改旧测试对得上任务 → done，回报和结果卡都写明改了旧测试和理由', async () => {
  const f = fixture({ judge: { fits: true, reason: '任务要求把 1 换成 2' } });
  await editTest(f);
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'done' });
  expect(f.nudges()).toBe(0); expect(f.card()).toBeNull();
  expect(present(f.reports()[0])).toMatchObject({ verdict: 'pass', tamper: [], test_edits: { files: ['test/a.test.ts'], fits: true, reason: '任务要求把 1 换成 2' } });
  expect(f.fake?.requests).toHaveLength(1);
  expect(JSON.parse(f.inbound())).toMatchObject({ test_edits: { fits: true } });
  expect(String((JSON.parse(f.inbound()) as { result?: unknown }).result ?? f.inbound())).toContain('改了旧测试');
  expect(said(f)).toContain('完成了；改了旧测试 ');
  const card = present(resultCard(f.ledger, f.ticket.id));
  expect(card.did.find((r) => r.id === 'tamper')).toMatchObject({ text: '改了旧测试 1 个，元看过和任务对得上', evidence: 'test/a.test.ts\n元看过：任务要求把 1 换成 2' });
  expect(card.not.find((r) => r.id === 'tamper')).toBeUndefined();
});

it('配了模型：元看了对不上任务 → 仍停在 waiting_user，卡上写明元的理由', async () => {
  const f = fixture({ judge: { fits: false, reason: '删了无关用例' } });
  await editTest(f);
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'waiting_user', outcome: null });
  expect(f.nudges()).toBe(0);
  expect(present(f.reports()[0])).toMatchObject({ verdict: 'unknown', tamper: ['test/a.test.ts'], test_edits: { fits: false } });
  expect(present(f.card()).lines).toEqual(['删改了已有测试：test/a.test.ts（元看了，和任务对不上：删了无关用例）']);
  expect(present(resultCard(f.ledger, f.ticket.id)).not.find((r) => r.id === 'tamper')).toMatchObject({ text: '删改了已有测试 1 个', evidence: 'test/a.test.ts\n元看了，和任务对不上：删了无关用例' });
  expect(JSON.parse(f.inbound())).toMatchObject({ test_edits: { fits: false } });
  const line = said(f); expect(line).toContain('停在核实：删改了已有测试：'); expect(line).toContain('删了无关用例'); expect(line).not.toContain('核实或运行受阻');
});
