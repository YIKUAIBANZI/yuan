import { ticketTmpPath } from '../src/workers/sandbox.ts';
import { dataBlock } from '../src/agent/data.ts';
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import type { Assignment, Effect, WorkerAdapter } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { EffectDispatcher } from '../src/ledger/effects.ts';
import { reconcileLedger, processExitCheck } from '../src/ledger/reconcile.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { AcpAdapter } from '../src/workers/acp-adapter.ts';
import { git } from '../src/workers/worktree.ts';
import { initDataDir } from '../src/init.ts';
import { loadWorkers } from '../src/workers/registry.ts';
import { waitFor, jsonLines, present } from './helpers.ts';
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function fixture(scenes: string[] = ['normal'], completion: string[] = [], external = true) {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-recovery-')); initDataDir(dir); const repo = join(dir, 'repo'); mkdirSync(repo); git(repo, ['init']); git(repo, ['-c','user.name=Fake','-c','user.email=fake@example.invalid','commit','--allow-empty','-m','base']);
  const ledger = new Ledger(dir); const tickets = new Tickets(ledger); const workers = loadWorkers(join(dir, 'config/workers.yaml')); workers.workers = { 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } }; workers.sandbox = true; workers.workers['claude-code'] = { adapter: 'claude-agent-acp', executable: process.execPath };
  let starts = 0; let wakes = 0; const logs: string[] = [];
  const adapter: WorkerAdapter = { start: async (input) => {
    const log = join(dir, `rpc-${starts}.jsonl`); logs.push(log); const scene = scenes[Math.min(starts++, scenes.length - 1)] ?? 'normal';
    return new AcpAdapter({ env: { HOME: dir, PATH: process.env.PATH }, command: { command: process.execPath, args: [fileURLToPath(new URL('./fake-acp-agent.ts', import.meta.url)), scene, log] } }).start({ ...input, ...(!external && { onSession: () => {} }) });
  } };
  const runner = new WorkerRunner({ ledger, dataDir: dir, workers, env: { PATH: process.env.PATH }, adapter, emit: () => {}, wakeRouter: () => { wakes++; }, wakeEffects: () => { dispatcher.kick(); }, cancelGraceMs: 10 });
  const dispatcher = new EffectDispatcher({ ledger, execute: (e) => runner.execute(e), onFailed: runner.effectFailed, backoffMs: [0,0,0,0] });
  cleanups.push(async () => { await dispatcher.close(); await runner.close();
    for (const log of logs) for (const row of jsonLines(log)) if (row.kind === 'env') expect(() => process.kill(row.pid as number, 0)).toThrow();
    // waiting_user 的票按设计不清 TMPDIR，夹具自己收尾。
    for (const { id } of ledger.db.prepare('SELECT id FROM tickets').all() as { id: string }[]) rmSync(ticketTmpPath(id), { recursive: true, force: true });
    ledger.close(); rmSync(dir, { recursive: true, force: true });
  });
  const dispatch = (op = 'dispatch:turn:1') => tickets.dispatch(op, { completion, title: '中文任务', goal: 'fake goal', repo, worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac' });
  return { dir, repo, ledger, tickets, workers, runner, dispatcher, dispatch, logs, starts: () => starts, wakes: () => wakes };
}
it('duplicate effect and replay create one worktree, one process and no duplicate events/report', async () => {
  const f = fixture(); const ticket = f.dispatch(); const effect = f.ledger.db.prepare('SELECT * FROM effects').get() as Effect;
  await f.dispatcher.runOnce(); await waitFor(() => f.tickets.latest(ticket.id)?.status === 'completed');
  const before = f.ledger.db.prepare('SELECT count(*) AS n FROM worker_events').get();
  await f.runner.execute(effect); expect(f.dispatch().id).toBe(ticket.id); expect(f.starts()).toBe(1);
  expect(f.ledger.db.prepare('SELECT count(*) AS n FROM worker_events').get()).toEqual(before);
  expect(f.ledger.db.prepare("SELECT count(*) AS n FROM inbound WHERE source='worker'").get()).toEqual({ n: 1 });
  expect(git(f.repo, ['worktree','list','--porcelain']).match(/worktree /g)).toHaveLength(2);
  const inbound = f.ledger.pending()[0]; expect(inbound?.body).toContain('baseline'); expect(inbound?.body).toContain('yuan/'); expect(inbound?.body).toContain('git_log');
});
it('permission denial is durable and included in terminal report', async () => {
  const f = fixture(['permission']); const ticket = f.dispatch(); f.dispatcher.kick();
  await waitFor(() => f.tickets.latest(ticket.id)?.status === 'completed');
  expect(f.ledger.db.prepare("SELECT count(*) AS n FROM approvals WHERE status='denied'").get()).toEqual({ n: 1 });
  expect(f.ledger.pending()[0]?.body).toContain('/outside/forbidden');
  expect(f.ledger.pending()[0]?.body).toContain('denied_actions');
  expect(f.tickets.list()[0]?.events.some((e) => e.kind === 'permission_denied')).toBe(true);
});
it('runtime crash becomes unknown then new Assignment resumes same Session/worktree, no old prompt rerun', async () => {
  const f = fixture(['crash','normal']); const ticket = f.dispatch(); f.dispatcher.kick();
  await waitFor(() => f.tickets.latest(ticket.id)?.status === 'completed');
  const assignments = f.ledger.db.prepare('SELECT * FROM assignments ORDER BY rowid').all() as Assignment[];
  expect(assignments.map((a) => a.status)).toEqual(['unknown','completed']); expect(assignments[0]?.session_id).toBe(assignments[1]?.session_id);
  const resume = jsonLines(f.logs[1] ?? '').find((r) => r.method === 'session/resume'); expect(resume).toBeDefined();
  const prompt = jsonLines(f.logs[1] ?? '').find((r) => r.method === 'session/prompt'); expect(JSON.stringify(prompt)).toContain('先查看 git log');
  expect(f.starts()).toBe(2); expect(f.ledger.db.prepare('SELECT count(*) AS n FROM sessions').get()).toEqual({ n: 1 });
});
it('three crashed workers exhaust exactly two resumes and notify Banz of failure', async () => {
  const f = fixture(['crash']); const ticket = f.dispatch(); f.dispatcher.kick(); await waitFor(() => f.tickets.latest(ticket.id)?.status === 'failed');
  expect(f.starts()).toBe(3); expect(f.tickets.get(ticket.id)?.outcome).toBe('failed'); expect(f.ledger.pending()[0]?.body).toContain('最后一次报错');
  expect(f.tickets.latest(ticket.id)?.error).toContain('2 次');
});
it('reconcile inflight with external_id is done, attempts retained; only a resume is enqueued', () => {
  const f = fixture(); const ticket = f.dispatch(); const a = present(f.tickets.latest(ticket.id));
  f.ledger.db.prepare("UPDATE assignments SET status='starting' WHERE id=?").run(a.id); f.ledger.db.prepare('UPDATE sessions SET external_id=? WHERE id=?').run('existing', a.session_id);
  f.ledger.db.exec("UPDATE effects SET status='inflight',attempts=2");
  reconcileLedger({ ledger: f.ledger, notify: f.runner.report }); reconcileLedger({ ledger: f.ledger, notify: f.runner.report });
  expect(f.ledger.db.prepare('SELECT kind,status,attempts FROM effects ORDER BY rowid').all()).toEqual([{ kind: 'start_assignment', status: 'done', attempts: 2 }, { kind: 'resume', status: 'pending', attempts: 0 }]);
  expect(f.tickets.assignment(a.id).status).toBe('unknown'); expect(f.tickets.latest(ticket.id)?.status).toBe('queued'); expect(f.starts()).toBe(0);
});
it('reconcile no external_id fails running and notifies; pending inflight keeps attempts', () => {
  const f = fixture(); const ticket = f.dispatch(); const a = present(f.tickets.latest(ticket.id));
  f.ledger.db.prepare("UPDATE assignments SET status='running' WHERE id=?").run(a.id); f.ledger.db.exec("UPDATE effects SET status='inflight',attempts=3");
  reconcileLedger({ ledger: f.ledger, notify: f.runner.report });
  expect(f.tickets.assignment(a.id).status).toBe('failed'); expect(f.ledger.pending()[0]?.source).toBe('worker');
  expect(f.ledger.db.prepare('SELECT status,attempts FROM effects').get()).toEqual({ status: 'pending', attempts: 3 });
});
it('reconcile is atomic including failure report and never says stopped without exit confirmation', () => {
  const f = fixture(); const ticket = f.dispatch(); const a = present(f.tickets.latest(ticket.id));
  f.tickets.cancel('cancel:1', ticket.id);
  reconcileLedger({ ledger: f.ledger, notify: f.runner.report, confirmExit: () => false }); expect(f.tickets.assignment(a.id).status).toBe('stop_requested'); expect(f.ledger.pending()).toHaveLength(0);
  expect(() => reconcileLedger({ ledger: f.ledger, notify: () => { throw new Error('fake DB failure'); }, confirmExit: () => true })).toThrow(); expect(f.tickets.assignment(a.id).status).toBe('stop_requested');
  reconcileLedger({ ledger: f.ledger, notify: f.runner.report, confirmExit: () => true }); expect(f.tickets.assignment(a.id).status).toBe('stopped'); expect(f.ledger.pending()[0]?.body).toContain('已确认停止');
});
it('cancel silent/ignoring worker records request first, then confirms actual exit', async () => {
  const f = fixture(['ignore-cancel']); const ticket = f.dispatch(); f.dispatcher.kick(); await waitFor(() => f.tickets.latest(ticket.id)?.status === 'running');
  expect(f.tickets.cancel('cancel:1', ticket.id)).toEqual({ text: '已请求停止' }); expect(f.tickets.view(ticket.id)?.wording.confirmed).toBeNull();
  f.dispatcher.kick(); await waitFor(() => f.tickets.latest(ticket.id)?.status === 'stopped'); expect(f.tickets.view(ticket.id)?.wording.confirmed).toBe('已确认停止');
});
it('task view shows the real command from tool_call_update, not the placeholder title', () => {
  const f = fixture(); const ticket = f.dispatch(); const a = f.tickets.latest(ticket.id); if (!a) throw new Error('no assignment');
  f.tickets.event(a.id, 'tool_call', { toolCallId: 't1', title: 'Terminal', name: 'Bash' });
  f.tickets.event(a.id, 'tool_result', { toolCallId: 't1', title: 'pytest -q' });
  f.tickets.event(a.id, 'tool_result', { toolCallId: 't1', status: 'completed' });
  f.tickets.event(a.id, 'tool_call', { toolCallId: 't2', title: 'Terminal', name: 'Bash' });
  const titles = f.tickets.view(ticket.id)?.events.map((e) => (JSON.parse(e.payload) as { title?: string }).title);
  expect(titles).toEqual(['pytest -q', 'Terminal']);
});
it('任务视图里的工具调用：占位 pending 由后续更新补成 completed，标题和状态分两条更新来也都取到', () => {
  const f = fixture(); const ticket = f.dispatch(); const a = f.tickets.latest(ticket.id); if (!a) throw new Error('no assignment');
  f.tickets.event(a.id, 'tool_call', { toolCallId: 't1', title: 'Terminal', name: 'Bash', status: 'pending' });
  f.tickets.event(a.id, 'tool_result', { toolCallId: 't1', title: 'pytest -q' });
  f.tickets.event(a.id, 'tool_result', { toolCallId: 't1', status: 'completed' });
  f.tickets.event(a.id, 'tool_call', { toolCallId: 't2', title: 'Terminal', name: 'Bash', status: 'pending' });
  const payloads = f.tickets.view(ticket.id)?.events.map((e) => JSON.parse(e.payload) as { title?: string; status?: string });
  expect(payloads).toMatchObject([{ title: 'pytest -q', status: 'completed' }, { title: 'Terminal', status: 'pending' }]);
});
it('stop wording says delivered only when the cancel actually reached a live worker', () => {
  const f = fixture(); const ticket = f.dispatch(); const a = f.tickets.latest(ticket.id); if (!a) throw new Error('no assignment');
  f.tickets.transition(a.id, 'starting'); f.tickets.transition(a.id, 'running'); f.tickets.cancel('cancel:1', ticket.id);
  const finishCancel = (result: string) => f.ledger.db.prepare("UPDATE effects SET status='done',result=? WHERE kind='send_cancel'").run(JSON.stringify(result));
  finishCancel('Assignment 已结束'); expect(f.tickets.view(ticket.id)?.wording.delivered).toBeNull();
  finishCancel('已送达工人'); expect(f.tickets.view(ticket.id)?.wording.delivered).toBe('已送达工人');
});
it('cancel with no live worker confirms exit without claiming delivery', async () => {
  const f = fixture(); const ticket = f.dispatch(); const a = f.tickets.latest(ticket.id); if (!a) throw new Error('no assignment');
  f.ledger.db.prepare("UPDATE effects SET status='done' WHERE kind='start_assignment'").run(); // 否则 start 先替 cancel 走完，测不到这条路
  f.tickets.transition(a.id, 'starting'); f.tickets.transition(a.id, 'running'); f.tickets.cancel('cancel:1', ticket.id);
  f.dispatcher.kick(); await waitFor(() => !!f.ledger.db.prepare("SELECT 1 FROM effects WHERE kind='send_cancel' AND status='done'").get());
  expect(f.tickets.view(ticket.id)?.wording).toEqual({ recorded: '停止请求已记录', delivered: null, confirmed: '已确认停止' });
});
it('pid reuse never kills the unrelated process', () => {
  const f = fixture(); const ticket = f.dispatch(); const a = present(f.tickets.latest(ticket.id));
  let killed = false; const check = processExitCheck(() => 'reused-process', () => { killed = true; });
  expect(check({ ...a, pid: process.pid, process_command: 'old-process' }, true)).toBe(true); expect(killed).toBe(false);
  expect(processExitCheck(() => null)({ ...a, pid: process.pid, process_command: 'old' }, true)).toBe(false); expect(() => process.kill(process.pid, 0)).not.toThrow();
});
it.each(['bad-mode', 'bad-mode-hangup', 'extra-tools', 'mcp', 'model', 'missing-init', 'set-mode-fail'])('%s ends Assignment failed, does not resume or retry a weaker mode', async (scene) => {
  const f = fixture([scene]); if (scene === 'model') f.ledger.db.prepare("INSERT OR REPLACE INTO brain_picks(brain, model, effort, updated_at) VALUES('claude', 'expected-model', NULL, '2026-12-07')").run(); const ticket = f.dispatch(); f.dispatcher.kick(); await waitFor(() => f.tickets.latest(ticket.id)?.status === 'failed');
  expect(f.starts()).toBe(1); expect(f.ledger.pending()[0]?.body).toContain(scene === 'set-mode-fail' ? 'default' : scene === 'model' ? '工人模型与派工不符：要 expected-model' : 'init'); expect(f.ledger.db.prepare('SELECT kind FROM effects').all()).toEqual([{ kind: 'start_assignment' }]);
});
it('worker injection including forged close marker is escaped when handed to the model', async () => {
  const f = fixture(['injection']); const ticket = f.dispatch(); f.dispatcher.kick(); await waitFor(() => f.tickets.latest(ticket.id)?.status === 'completed');
  const body = dataBlock('task_event', f.ledger.pending()[0]?.body ?? ''); expect(body).toContain('&lt;/worker_data&gt;'); expect(body).not.toContain('<instruction>');
  expect(readFileSync(join(f.dir, 'rpc-0.jsonl'), 'utf8')).not.toContain('ANTHROPIC_API_KEY');
});
// 工人结束本轮不等于完成：只有程序能核实的事实才记 done，工人自述不算。
it.each([
  ['normal', null, '卡住了，等你处理', '没有提交'],
  ['commit', 'done', '已确认完成', '有提交、工作区干净'],
  ['commit-dirty', null, '卡住了，等你处理', '已跟踪文件有未提交改动'],
  ['commit-denied', 'done', '已确认完成', 'Mandate 外被拒只汇报'],
])('%s: outcome=%s，状态条"%s"（%s）', async (scene, outcome, confirmed, reason) => {
  const f = fixture([scene], ['new_commit','clean_tree'], false); const ticket = f.dispatch(); f.dispatcher.kick();
  await waitFor(() => f.tickets.latest(ticket.id)?.status === 'completed' && f.tickets.get(ticket.id)?.status === (outcome ? 'ended' : 'waiting_user'));
  expect(f.tickets.get(ticket.id)?.outcome,reason).toBe(outcome);
  const view = present(f.tickets.view(ticket.id)); expect(view.outcome).toBe(outcome); expect(view.wording.confirmed).toBe(confirmed);
  const facts = JSON.parse(present(f.ledger.pending()[0]).body) as { outcome: string; uncommitted_files: string };
  expect(facts.outcome).toBe(outcome); expect(facts.uncommitted_files).toBe(scene === 'commit-dirty' ? 'work.txt' : '');
});
it.each([
  ['没有 worktree', null],
  ['git 读不出事实', '/nonexistent/yuan-worktree'],
])('%s 时核实不了，不能说完成', (_name, cwd) => {
  const f = fixture(); const ticket = f.dispatch(); const a = present(f.tickets.latest(ticket.id));
  f.ledger.db.prepare('UPDATE sessions SET cwd=?,baseline=? WHERE id=?').run(cwd, 'HEAD', a.session_id);
  f.ledger.db.prepare("UPDATE assignments SET status='completed' WHERE id=?").run(a.id);
  f.ledger.db.prepare("UPDATE tickets SET status='running' WHERE id=?").run(ticket.id);
  f.runner.report(a.id, 'end_turn', '全部做完了，放心');
  expect(f.tickets.get(ticket.id)?.outcome).toBeNull(); expect(f.tickets.view(ticket.id)?.wording.confirmed).toBe('卡住了，等你处理');
});
