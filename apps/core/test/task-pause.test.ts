import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { PRESET_RULES } from '@yuan/shared';
import type { TakeoverResponse, TaskView, WorkerResult, WorkerStart } from '@yuan/shared';
import { BrainPermits } from '../src/agent/brain/permits.ts';
import { planBlock, planViews, stagePlans, writePlan, type PlanDeps } from '../src/agent/plans.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { panelCatalog } from '../src/http/task-panel.ts';
import { decideApproval } from '../src/ledger/approval-decide.ts';
import { clearApprovalExecutors, registerApprovalExecutor } from '../src/ledger/approval-executors.ts';
import { Ledger } from '../src/ledger/db.ts';
import { addApproval, listInbox } from '../src/ledger/inbox.ts';
import { quotaSample } from '../src/metrics/calls.ts';
import { reconcileLedger, type ExitCheck } from '../src/ledger/reconcile.ts';
import { stageReports } from '../src/ledger/reports.ts';
import { requestSteer } from '../src/ledger/steers.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { waitPermission } from '../src/workers/pending-permissions.ts';
import { parseWorkerQuota } from '../src/workers/quota.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { ticketTmpPath } from '../src/workers/sandbox.ts';
import type { runSandboxedTest } from '../src/workers/srt.ts';
import { git } from '../src/workers/worktree.ts';
import { present, testWorkers, waitFor } from './helpers.ts';
import { fixture as m3 } from './m3-fixture.ts';

// 主人按暂停、继续、换工人：FakeAcpAgent 走真 runner，收到取消就回 cancelled。
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
type F = ReturnType<typeof fixture>;
function fixture(scene?: string) {
  const f = m3(scene);
  f.workers.workers.other = { adapter: 'claude-agent-acp', executable: process.execPath };
  return f;
}
const post = async (f: F, what: string, body: unknown = {}) => {
  const r = await f.req(`/api/tasks/${f.ticket.id}/${what}`, body);
  return { status: r.status, body: await r.json() as { error?: string; ticket_id?: string; text?: string; task: TaskView } };
};
const view = (f: F) => present(f.tickets.view(f.ticket.id));
const running = async (f: F) => { await f.auth(); await f.execute('start_assignment'); await waitFor(() => f.latest().status === 'running'); };
const paused = async (f: F) => { await running(f); expect((await post(f, 'pause')).status).toBe(202); await f.execute('send_cancel'); expect(view(f).waiting_on).toBe('paused'); };
const rounds = (f: F) => f.ledger.db.prepare('SELECT worker,status,cancel_kind FROM assignments WHERE ticket_id=? ORDER BY rowid').all(f.ticket.id);
const prompts = (f: F) => f.rows().filter(r => r.method === 'session/prompt').map(r => JSON.stringify(r.params));
const reconcile = (f: F, confirmExit: ExitCheck = () => true) => reconcileLedger({ ledger: f.ledger, notify: f.runner.report, canSwitch: f.runner.canSwitch, confirmExit });
const steer = (f: F, text: string) => requestSteer(f.ledger, { ticketId: f.ticket.id, text, source: 'card', op: `steer:${text}` });

it('暂停：没确认前只说正在暂停；确认后停在原处；继续是同一张票、同一个会话', async () => {
  const f = fixture(); await running(f);
  expect(view(f).controls).toEqual(['pause', 'switch', 'stop']);
  const before = f.tickets.session(f.latest().session_id);
  const r = await post(f, 'pause');
  expect(r.body.task).toMatchObject({ pausing: true, controls: ['stop'], wording: { confirmed: '正在暂停' }, ticket_status: 'running' });
  expect(r.body.task.waiting_on).toBeUndefined();
  expect((await post(f, 'pause')).status).toBe(409); expect((await post(f, 'resume')).status).toBe(409);
  await f.execute('send_cancel');
  expect(view(f)).toMatchObject({ ticket_status: 'waiting_user', outcome: null, waiting_on: 'paused', can_accept: false, controls: ['resume', 'switch', 'stop'], wording: { confirmed: '已暂停' } });
  expect(view(f).pausing).toBeUndefined();
  expect(f.tickets.session(f.latest().session_id)).toEqual(before);
  const go = await post(f, 'resume');
  expect(go.status).toBe(202); expect(go.body.task).toMatchObject({ ticket_status: 'running', steers: [], controls: ['pause', 'switch', 'stop'] });
  expect((await post(f, 'resume')).status).toBe(409);
  await f.execute('resume'); await waitFor(() => f.latest().status === 'running');
  expect(f.latest().session_id).toBe(before.id);
  expect(prompts(f)).toHaveLength(2); expect(prompts(f)[1]).toContain('主人按了暂停'); expect(prompts(f)[1]).toContain('不要重做已完成的部分');
});

it('暂停不进「等你」、不出汇报、不叫醒元；元看到的是暂停着', async () => {
  const f = fixture(); await paused(f);
  stageReports(f.ledger, Date.now()); stageReports(f.ledger, Date.now() + 3_600_000);
  expect(f.ledger.pending()).toEqual([]);
  expect(f.ledger.db.prepare('SELECT * FROM report_batches').all()).toEqual([]);
  expect(listInbox(f.ledger)).toEqual([]);
  expect(panelCatalog(f.ledger, 'Asia/Shanghai').find(e => e.id === f.ticket.id)?.scope).toBe('running');
  expect(f.runner.resumeQuota(new Date(Date.now() + 9 * 86_400_000))).toEqual([]);
  reconcile(f); expect(view(f).waiting_on).toBe('paused');
});

it('正在暂停时点停止、暂停以后点停止，都是真停', async () => {
  const f = fixture(); await running(f); await post(f, 'pause'); await post(f, 'cancel');
  expect(view(f).pausing).toBeUndefined(); expect(view(f).controls).toEqual([]);
  await f.execute('send_cancel');
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'cancelled' });
  const g = fixture(); await paused(g);
  expect((await post(g, 'cancel')).body.task).toMatchObject({ ticket_status: 'ended', outcome: 'cancelled', wording: { confirmed: '已确认停止' } });
  expect((await post(g, 'resume')).status).toBe(409);
});

it('还没开工就暂停：继续时照头一次开工，暂停前后补的话都带上', async () => {
  const f = fixture(); await f.auth(); steer(f, '先补的');
  await post(f, 'pause'); await f.execute('start_assignment');
  expect(view(f)).toMatchObject({ waiting_on: 'paused', ticket_status: 'waiting_user' });
  expect(f.effects().filter(e => e.kind === 'send_steer' && e.status === 'pending')).toEqual([]);
  steer(f, '后补的'); await f.execute('send_steer');
  expect(view(f).ticket_status).toBe('running');
  await f.execute('start_assignment'); await waitFor(() => f.latest().status === 'running');
  expect(prompts(f)).toHaveLength(1); expect(prompts(f)[0]).toContain('先补的'); expect(prompts(f)[0]).toContain('后补的');
});

it('暂停中补一句就接着跑；暂停前没送到的那句不叫醒它，继续时一起带上', async () => {
  const f = fixture(); await running(f); steer(f, '还没送到'); await post(f, 'pause'); await f.execute('send_cancel');
  expect(view(f)).toMatchObject({ waiting_on: 'paused', steers: [{ status: 'recorded' }] });
  expect(f.effects().filter(e => e.status === 'pending')).toEqual([]);
  steer(f, '接着做这个'); await f.execute('send_steer'); await f.execute('resume');
  await waitFor(() => view(f).steers.every(s => s.status === 'adopted'));
  expect(prompts(f)[1]).toContain('还没送到'); expect(prompts(f)[1]).toContain('接着做这个');
});

it('补话正在打断工人时按暂停：停在暂停，那句不丢', async () => {
  const f = fixture('slow-cancel:200'); await running(f); steer(f, '改标题');
  const sending = f.execute('send_steer'); await waitFor(() => f.latest().cancel_kind === 'steer');
  await post(f, 'pause'); await sending; await f.execute('send_cancel');
  expect(view(f)).toMatchObject({ waiting_on: 'paused', steers: [{ status: 'recorded' }] });
  expect(rounds(f)).toHaveLength(1);
});

it('重启对账：确认退出的落成暂停；确认不了的还是正在暂停，照旧再发一次停', async () => {
  const f = fixture(); await running(f); await post(f, 'pause');
  await f.restart();
  reconcile(f, () => false);
  expect(view(f)).toMatchObject({ pausing: true, ticket_status: 'running' });
  expect(f.effects().filter(e => e.kind === 'send_cancel')).toHaveLength(2);
  reconcile(f);
  expect(view(f)).toMatchObject({ waiting_on: 'paused', ticket_status: 'waiting_user', wording: { confirmed: '已暂停' } });
  expect(f.ledger.pending()).toEqual([]);
});

it('在跑时换人：先停下，确认的同一刻换过去；期间说得出要换给谁', async () => {
  const f = fixture(); await running(f);
  const choices = await (await f.req(`/api/tasks/${f.ticket.id}/takeover`)).json() as TakeoverResponse;
  expect(choices.reason).toBeUndefined(); expect(choices.worker).toBe('fake'); expect(choices.options.map(o => o.worker)).toEqual(['other']);
  expect((await post(f, 'takeover', { worker: 'fake' })).status).toBe(409);
  const r = await post(f, 'takeover', { worker: 'other' });
  expect(r.status).toBe(202); expect(r.body.ticket_id).toBe(f.ticket.id);
  expect(r.body.task).toMatchObject({ pausing: true, switching_to: 'other', worker: 'fake', controls: ['stop'] });
  await f.execute('send_cancel');
  expect(rounds(f)).toEqual([{ worker: 'fake', status: 'stopped', cancel_kind: 'pause' }, { worker: 'other', status: 'queued', cancel_kind: null }]);
  expect(view(f).switching_to).toBeUndefined(); expect(view(f)).toMatchObject({ worker: 'other', ticket_status: 'running' });
  await f.execute('start_assignment'); await waitFor(() => f.latest().status === 'running');
  expect(prompts(f)[1]).toContain('主人换了工人'); expect(f.ledger.pending()).toEqual([]);
});

it('在跑的单换给额度读数已经 99% 的工人：停稳后照换，这张票也记成主人定的', async () => {
  for (const restart of [false, true]) {
    const f = fixture(); await running(f);
    quotaSample(f.ledger, { who: 'brain:claude', window: 'seven_day', windowMins: 10080, usedPct: 99, resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString() });
    expect((await post(f, 'takeover', { worker: 'other' })).status).toBe(202);
    if (restart) { await f.restart(); reconcile(f); } else await f.execute('send_cancel');
    expect(view(f)).toMatchObject({ worker: 'other', ticket_status: 'running' });
    expect(JSON.parse(present(f.tickets.get(f.ticket.id)).mandate)).toMatchObject({ keep_worker: true });
  }
});

it('在跑时换人途中重启：对账确认退出就换过去；换人目标没了就停在暂停；中途点了停止就停', async () => {
  const f = fixture(); await running(f); await post(f, 'takeover', { worker: 'other' });
  await f.restart(); expect(view(f).switching_to).toBe('other'); reconcile(f);
  expect(view(f)).toMatchObject({ worker: 'other', ticket_status: 'running' });
  const g = fixture(); await running(g); await post(g, 'takeover', { worker: 'other' }); delete g.workers.workers.other;
  await g.execute('send_cancel');
  expect(view(g)).toMatchObject({ waiting_on: 'paused', worker: 'fake' }); expect(view(g).switching_to).toBeUndefined();
  const h = fixture(); await running(h); await post(h, 'takeover', { worker: 'other' }); await post(h, 'cancel');
  expect(view(h).switching_to).toBeUndefined(); await h.execute('send_cancel');
  expect(h.tickets.get(h.ticket.id)).toMatchObject({ status: 'ended', outcome: 'cancelled' }); expect(rounds(h)).toHaveLength(1);
});

it('暂停着换人：原票当场换，没送到的补充带给新工人；元的 takeover_task 也行', async () => {
  const f = fixture(); await running(f); steer(f, '按钮要圆角'); await post(f, 'pause'); await f.execute('send_cancel');
  const tool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger: f.ledger, writer: f.writer, workers: f.workers, dataDir: f.d, deviceId: 'mac', turnId: 'sw', threadId: 'thr-main', wake: () => {}, updated: () => {} }).find(t => t.name === 'takeover_task'));
  expect((await tool.execute('s', { ticket_id: f.ticket.id, worker: 'fake' })).details).toMatchObject({ ok: false, code: 'takeover_same_worker' });
  const r = (await tool.execute('t', { ticket_id: f.ticket.id, worker: 'other' })).details as { ok: boolean; ticket_id: string; text: string };
  expect(r).toMatchObject({ ok: true, ticket_id: f.ticket.id }); expect(r.text).toContain('主人换了工人');
  await f.execute('start_assignment'); await waitFor(() => f.latest().status === 'running');
  expect(prompts(f)[1]).toContain('按钮要圆角'); expect(prompts(f)[1]).toContain('上一个工人：fake');
});

it('额度停下的票点继续：不塞补充，同一会话接着做，额度卡收掉', async () => {
  const f = fixture(); await running(f); const a = f.latest();
  f.ledger.db.transaction(() => { f.tickets.event(a.id, 'worker_quota', present(parseWorkerQuota("You've hit your 5-hour limit · resets 5:10am (Asia/Shanghai)") ?? undefined)); f.tickets.transition(a.id, 'completed'); f.runner.report(a.id, '额度'); })();
  expect(view(f).controls).toEqual(['resume', 'switch', 'stop']); expect(listInbox(f.ledger)).toHaveLength(1);
  expect((await post(f, 'resume')).body.task).toMatchObject({ ticket_status: 'running', steers: [] });
  expect(listInbox(f.ledger)).toEqual([]);
  expect(f.effects().at(-1)).toMatchObject({ kind: 'resume' }); expect(f.latest().session_id).toBe(a.session_id);
});

it('受阻的票能换不能继续；在等审批、在提问的不能换', async () => {
  const f = fixture(); await running(f); f.tickets.transition(f.latest().id, 'completed'); f.tickets.setState(f.ticket.id, 'waiting_user', null);
  expect(view(f)).toMatchObject({ waiting_on: 'blocked', controls: ['switch', 'stop'] });
  expect((await post(f, 'resume')).status).toBe(409);
  addApproval(f.ledger, f.ticket.id, 'worker_permission', { action: 'push' });
  expect(view(f).controls).toEqual(['stop']); expect((await post(f, 'takeover', { worker: 'other' })).status).toBe(409);
});

it('暂停时：工人挂着等的那张权限卡作废，元代做的外部工具卡留着；暂停中批了也等继续后再做，不叫醒工人', async () => {
  const f = fixture(); await running(f); const a = f.latest();
  registerApprovalExecutor('external_tool', async () => '发了'); cleanup.push(clearApprovalExecutors);
  const live = addApproval(f.ledger, f.ticket.id, 'worker_permission', { assignment_id: a.id, action: 'push', request: {} });
  const answer = waitPermission(f.ledger, live);
  const tool = addApproval(f.ledger, f.ticket.id, 'worker_permission', { assignment_id: a.id, action: 'external_tool', tool: 'notes.send' });
  await post(f, 'pause'); await f.execute('send_cancel');
  expect(await answer).toMatchObject({ allow: false, cancelled: true });
  expect(f.ledger.db.prepare('SELECT id,status FROM approvals ORDER BY rowid').all()).toEqual([{ id: live, status: 'expired' }, { id: tool, status: 'pending' }]);
  decideApproval(f.ledger, tool, 'approve', 'chat:web');
  await expect(f.runner.execute(present(f.effects().find(e => e.kind === 'execute_approval')))).rejects.toThrow('暂停');
  expect(view(f).waiting_on).toBe('paused');
  const other = addApproval(f.ledger, f.ticket.id, 'worker_permission', { assignment_id: a.id, action: 'external_tool', tool: 'notes.del' });
  decideApproval(f.ledger, other, 'reject', 'chat:web');
  expect(f.effects().filter(e => e.kind === 'send_steer')).toEqual([]);
  expect(view(f)).toMatchObject({ waiting_on: 'paused', steers: [{ status: 'recorded' }] });
});

it('清单里的一步暂停：清单停在那步等着，不算停、不叫醒元；继续做完再往下', async () => {
  const f = fixture(); await f.auth();
  const deps: PlanDeps = { tickets: f.tickets, prepare: (step, extra) => ({ ok: true, input: { title: step.title, goal: step.expect, taskDir: join(f.d, 'tasks', step.key), worker: 'fake', threadId: extra.threadId, nodeId: 'mac', srcEventIds: [] } }) };
  const r = writePlan(f.ledger, 'op', { id: 't', threadId: 'thr-main', episodeId: null, srcEventIds: [], source: 'chat' }, { title: '两步', steps: [{ key: 'a', title: '甲', expect: '甲' }, { key: 'b', title: '乙', expect: '乙', after: ['a'] }] }, deps);
  if (!r.ok) throw new Error(r.text);
  const id = present(r.plan.steps[0]?.ticket_id ?? undefined);
  expect(f.tickets.pause('p', id)).toBe(true); await f.runner.execute(present(f.effects().at(-1)));
  expect(stagePlans(f.ledger, deps)).toEqual({ woke: false, changed: [], missed: [] });
  const plan = present(planViews(f.ledger).find(p => p.id === r.plan.id));
  expect(plan.status).toBe('active'); expect(plan.steps.map(s => s.status)).toEqual(['running', 'pending']);
  expect(planBlock(f.ledger, 'thr-main')).toContain('暂停着，等主人点继续');
  rmSync(ticketTmpPath(id), { recursive: true, force: true });
});

it('核实中暂停：核实停掉，不会变成做完；继续后工人再交一次才核实', async () => {
  const d = mkdtempSync(join(tmpdir(), 'yuan-pause-')); const repo = join(d, 'repo'); mkdirSync(repo);
  const ident = ['-c', 'user.name=Fake', '-c', 'user.email=fake@localhost'];
  git(repo, ['init']); git(repo, [...ident, 'commit', '--allow-empty', '-m', 'init']);
  const ledger = new Ledger(d); const tickets = new Tickets(ledger);
  const workers = testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath } }); workers.repo_test_commands = { [repo]: 'fake test' };
  let hold = true; const signals: AbortSignal[] = [];
  const runTest = vi.fn<typeof runSandboxedTest>(async (input) => {
    if (!hold) return { result: 'pass', exitCode: 0, outputTail: 'ok' };
    const signal = present(input.signal); signals.push(signal);
    return new Promise(resolve => signal.addEventListener('abort', () => resolve({ result: 'timeout', exitCode: null, outputTail: '中止' }), { once: true }));
  });
  const inputs: WorkerStart[] = []; const ends: ((r: WorkerResult) => void)[] = [];
  const runner = new WorkerRunner({ ledger, dataDir: d, workers, env: { PATH: process.env.PATH, HOME: d }, runTest, emit: () => {}, wakeEffects: () => {}, wakeRouter: () => {}, confirmExit: () => true,
    adapter: { start: async (input) => { inputs.push(input); input.onSession('s'); input.onEvent('init_verified', {}); return { pid: 0, command: 'fake', result: new Promise(r => ends.push(r)), cancel: async () => {}, kill: async () => {} }; } } });
  const { id } = tickets.dispatch('d', { title: 't', goal: 'g', repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: ['new_commit', 'tests_pass'] });
  cleanup.push(async () => { await runner.close(); ledger.close(); rmSync(ticketTmpPath(id), { recursive: true, force: true }); rmSync(d, { recursive: true, force: true }); });
  const next = async () => { const e = ledger.db.prepare("SELECT * FROM effects WHERE status='pending' ORDER BY rowid LIMIT 1").get() as Parameters<typeof runner.execute>[0]; await runner.execute(e); ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id); };
  await next(); const { cwd } = present(inputs[0]); writeFileSync(join(cwd, 'a.txt'), 'a'); git(cwd, ['add', '.']); git(cwd, [...ident, 'commit', '-m', 'a']);
  present(ends[0])({ stopReason: 'end_turn', lastMessage: '好了' }); await waitFor(() => signals.length > 0);
  expect(tickets.pause('p', id)).toBe(true); expect(tickets.view(id)?.wording.confirmed).toBe('正在暂停');
  await next();
  expect(signals[0]?.aborted).toBe(true); expect(tickets.view(id)).toMatchObject({ waiting_on: 'paused', outcome: null }); expect(ledger.pending()).toEqual([]);
  hold = false; expect(tickets.resume(id)).toBe(true); await next();
  present(ends[1])({ stopReason: 'end_turn', lastMessage: '好了' }); await waitFor(() => tickets.get(id)?.status === 'ended');
  expect(tickets.get(id)?.outcome).toBe('done');
});

it('没做成的照旧另开接手票：能换，不能暂停和继续；做完的什么都不给', async () => {
  const f = fixture(); await running(f); f.tickets.transition(f.latest().id, 'failed'); f.tickets.setState(f.ticket.id, 'ended', 'failed');
  expect(view(f).controls).toEqual(['switch']);
  expect((await post(f, 'pause')).status).toBe(409); expect((await post(f, 'resume')).status).toBe(409);
  const r = await post(f, 'takeover', { worker: 'other' }); expect(r.status).toBe(202); expect(r.body.ticket_id).not.toBe(f.ticket.id);
  expect(view(f).controls).toEqual([]);
  rmSync(ticketTmpPath(present(r.body.ticket_id)), { recursive: true, force: true });
});

it.each(['pause', 'takeover'])('工人挂着命令卡等批时 %s：卡马上收掉，不留一张批了也没人接的', async (what) => {
  const box: { permits?: BrainPermits } = {};
  const f = m3('permission', undefined, { approve: (ask, signal) => present(box.permits).approve(ask, signal),
    policy: () => ({ preset: 'strict', rules: PRESET_RULES.strict, allow_tmp_delete: false }) });
  f.workers.sandbox = false; f.workers.workers.other = { adapter: 'claude-agent-acp', executable: process.execPath };
  const permits = box.permits = new BrainPermits(f.ledger); const first = f.latest().id;
  await running(f); await waitFor(() => permits.pending().length === 1);
  expect(permits.task(present(permits.pending()[0]).id)).toEqual({ id: f.ticket.id, title: view(f).title });
  expect((await post(f, what, what === 'takeover' ? { worker: 'other' } : {})).status).toBe(202);
  await f.execute('send_cancel'); await waitFor(() => f.tickets.assignment(first).status === 'stopped');
  expect(permits.pending()).toEqual([]);
  expect(f.ledger.db.prepare("SELECT 1 FROM worker_events WHERE kind='permission_denied'").all()).toEqual([]);
});
