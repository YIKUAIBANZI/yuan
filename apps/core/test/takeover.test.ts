import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Effect, TakeoverResponse, TaskTranscriptResponse, WorkerResult, WorkerStart } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { WorkerRunner } from '../src/workers/runner.ts';
import { git } from '../src/workers/worktree.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { localWhen, reportWake } from '../src/agent/prompt.ts';
import { quotaSample } from '../src/metrics/calls.ts';
import { stageReports } from '../src/ledger/reports.ts';
import { initDataDir } from '../src/init.ts';
import { ticketTmpPath } from '../src/workers/sandbox.ts';
import { recommendWorker } from '../src/workers/takeover.ts';
import { requestSteer } from '../src/ledger/steers.ts';
import { ownerWords } from '../src/verify/test-edits.ts';
import { parseWorkerQuota, WorkerQuotaError } from '../src/workers/quota.ts';
import { listInbox } from '../src/ledger/inbox.ts';
import type { runSandboxedTest } from '../src/workers/srt.ts';
import { boardClient, present, waitFor, testConfig, testWorkers } from './helpers.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { createHttpApp, StreamHub } from '../src/http/server.ts';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';
import { fixture as m3 } from './m3-fixture.ts';

// 没做成的单接着做：真 git 临时仓库 + 进程内假工人；元走 takeover_task，看板走 /api/tasks/:id/takeover。
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
const ident = ['-c', 'user.name=Fake', '-c', 'user.email=fake@localhost'];
const commitFile = (cwd: string, file: string, text: string, msg: string) => { writeFileSync(join(cwd, file), text); git(cwd, ['add', file]); git(cwd, [...ident, 'commit', '-m', msg]); };
const apiModels = () => [{ id: 'm1', label: 'M1', spec: {} as never }];

function fixture() {
  const d = mkdtempSync(join(tmpdir(), 'yuan-takeover-')); initDataDir(d);
  const repo = join(d, 'repo'); mkdirSync(repo); git(repo, ['init']); git(repo, [...ident, 'commit', '--allow-empty', '-m', 'init']);
  const ledger = new Ledger(d); const tickets = new Tickets(ledger); const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai' });
  const workers = testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath }, other: { adapter: 'claude-agent-acp', executable: process.execPath },
    sub: { adapter: 'yuan-agent', executable: 'bundled', model: 'm1' } as never });
  workers.repo_test_commands = { [repo]: 'fake test' };
  workers.repo_test_exempt = { [repo]: '本测试不写测试文件' };
  const inputs: WorkerStart[] = []; const results: ((r: WorkerResult) => void)[] = []; const rejects: ((e: Error) => void)[] = [];
  const runTest = vi.fn<typeof runSandboxedTest>(async () => ({ result: 'pass', exitCode: 0, outputTail: 'ok' }));
  const runner = new WorkerRunner({ ledger, dataDir: d, workers, env: { PATH: process.env.PATH, HOME: d }, runTest, emit: () => {}, wakeEffects: () => {}, wakeRouter: () => {}, confirmExit: () => true, adapter: { start: async (input) => {
    inputs.push(input); input.onSession('fake-session'); input.onEvent('init_verified', {});
    input.onEvent('message_chunk', { content: { text: '写到第二步，卡在接口上' } });
    return { pid: 0, command: 'fake', result: new Promise<WorkerResult>((resolve, reject) => { results.push(resolve); rejects.push(reject); }), cancel: async () => {}, kill: async () => {} };
  } } });
  let turn = 0;
  const tool = (name: string) => present(taskTools({ status: { env: {}, apiModels }, ledger, writer, workers, dataDir: d, deviceId: 'mac', turnId: `tko:${++turn}`, threadId: 'thr-main', wake: () => {}, updated: () => {} }).find(t => t.name === name));
  const ids = new Set<string>();
  const dispatch = async (args: Record<string, unknown>) => (await tool('dispatch_task').execute('d', { worker: 'fake', ...args })).details as { ok: boolean; ticket_id: string; code?: string; reason?: string };
  const dispatchOk = async (args: Record<string, unknown>) => { const r = await dispatch(args); expect(r).toMatchObject({ ok: true }); ids.add(r.ticket_id); return r.ticket_id; };
  const takeover = async (args: Record<string, unknown>) => { const r = (await tool('takeover_task').execute('t', args)).details as { ok: boolean; ticket_id: string; text: string; code?: string }; if (r.ok) ids.add(r.ticket_id); return r; };
  const start = async () => { const e = ledger.db.prepare("SELECT * FROM effects WHERE status='pending' ORDER BY rowid LIMIT 1").get() as Effect; await runner.execute(e); ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id); return present(inputs.at(-1)); };
  const finish = async (id: string, stopReason = 'end_turn', lastMessage = 'done') => { present(results.at(-1))({ stopReason, lastMessage }); await waitFor(() => tickets.get(id)?.status === 'ended'); };
  const hitQuota = async (id: string, raw: string) => { present(rejects.at(-1))(new WorkerQuotaError(present(parseWorkerQuota(raw) ?? undefined))); await waitFor(() => tickets.get(id)?.status === 'waiting_user'); };
  const session = (id: string) => ledger.db.prepare('SELECT s.* FROM assignments a JOIN sessions s ON s.id=a.session_id WHERE a.ticket_id=? ORDER BY a.rowid DESC LIMIT 1').get(id) as { cwd: string; branch: string; baseline: string };
  const mandate = (id: string) => JSON.parse(present(tickets.get(id)).mandate) as Record<string, unknown>;
  const count = () => (ledger.db.prepare('SELECT COUNT(*) AS n FROM tickets').get() as { n: number }).n;
  cleanup.push(async () => { await runner.close(); ledger.close(); for (const id of ids) rmSync(ticketTmpPath(id), { recursive: true, force: true }); rmSync(d, { recursive: true, force: true }); });
  return { d, writer, repo, ledger, tickets, workers, runner, dispatch, dispatchOk, takeover, start, finish, hitQuota, session, mandate, count };
}

/** 带仓库的第一单：提交了 a.txt 和 handoff.md，然后工人出错（不是正常结束），票失败。 */
async function repoFailed(f: ReturnType<typeof fixture>) {
  const a = await f.dispatchOk({ title: '第一单', goal: '先做', repo: f.repo });
  const input = await f.start();
  commitFile(input.cwd, 'a.txt', 'a', 'A 的提交');
  commitFile(input.cwd, 'handoff.md', '进行中：接口还差鉴权一步\n', 'A 写交接');
  await f.finish(a, 'max_tokens', '');
  expect(f.tickets.get(a)).toMatchObject({ status: 'ended', outcome: 'failed' });
  return { a, branch: f.session(a).branch };
}

it('带仓库的失败单换人接手：新票从原分支接着做，提示词里是交接包而不是从头做', async () => {
  const f = fixture(); const { a, branch } = await repoFailed(f);
  const r = await f.takeover({ ticket_id: a, worker: 'other' });
  expect(r).toMatchObject({ ok: true }); expect(r.text).toContain('交给 other 接着做'); expect(r.text).toContain('fake 没做完');
  expect(f.mandate(r.ticket_id).continue_from).toEqual({ ticket_id: a, title: '第一单', branch, worker: 'fake', reason: 'max_tokens' });
  const input = await f.start();
  expect(f.tickets.latest(r.ticket_id)?.worker).toBe('other');
  expect(existsSync(join(input.cwd, 'a.txt'))).toBe(true);
  expect(f.session(r.ticket_id).baseline).toBe(git(f.repo, ['rev-parse', `refs/heads/${branch}`]));
  expect(input.prompt).toContain('这单接手「第一单」：上一个工人没做完（max_tokens）');
  expect(input.prompt).toContain('上一个工人的交接包');
  for (const part of ['上一个工人：fake', 'A 的提交', 'A 写交接', '进行中：接口还差鉴权一步', '写到第二步，卡在接口上']) expect(input.prompt).toContain(part);
});

it('接手的人做成了，整条链算完成；看板上原票指向接手票、接手票带接管链；同一张票再点一次还是那张接手票', async () => {
  const f = fixture(); const { a } = await repoFailed(f);
  const b = (await f.takeover({ ticket_id: a, worker: 'other' })).ticket_id;
  const input = await f.start(); commitFile(input.cwd, 'b.txt', 'b', 'B 的提交'); await f.finish(b);
  expect(f.tickets.get(b)).toMatchObject({ status: 'ended', outcome: 'done' });
  expect(f.tickets.view(a)?.taken_over_by).toEqual({ id: b, worker: 'other' });
  expect(f.tickets.view(b)).toMatchObject({ handover: { from: a, worker: 'fake', reason: 'max_tokens' }, chain: ['fake', 'other'] });
  const listed = new Map(f.tickets.list().map(v => [v.id, v]));
  expect(listed.get(a)?.taken_over_by?.id).toBe(b); expect(listed.get(b)?.chain).toEqual(['fake', 'other']);
  const before = f.count();
  expect((await f.takeover({ ticket_id: a, worker: 'sub' })).ticket_id).toBe(b);
  expect(f.count()).toBe(before);
  // 元汇报时点明是谁接手。
  stageReports(f.ledger, Date.now());
  const batches = f.ledger.db.prepare('SELECT inbound_id FROM report_batches ORDER BY rowid').all() as { inbound_id: string }[];
  const texts = batches.map(x => reportWake(f.ledger, x.inbound_id, '模板', 'Asia/Shanghai', f.workers.workers)?.text ?? '').join('\n');
  expect(texts).toContain('「第一单」是 other 接手 fake 没做完的（max_tokens）');
});

it('主人中途补的话跟着接手单走，再接手一次还在、不重复；批过权限的通知不带过去', async () => {
  const f = fixture();
  const a = await f.dispatchOk({ title: '数行数', goal: '先做', repo: f.repo });
  await f.start();
  const tell = (op: string, text: string) => {
    const s = requestSteer(f.ledger, { ticketId: a, source: 'card', op, text });
    f.ledger.db.prepare("UPDATE steers SET status='adopted' WHERE id=?").run(s.id);
    f.ledger.db.prepare("UPDATE effects SET status='done' WHERE kind='send_steer'").run();
  };
  const words = '再加个 --lines'; const grant = '主人批了「联网」，接着做原来的任务。';
  tell('steer-http-1', words); tell('task-grant:apv-1', grant);
  await f.finish(a, 'max_tokens', '');
  const owner = (id: string) => (JSON.parse(present(f.ledger.db.prepare('SELECT brief FROM tickets WHERE id=?').pluck().get(id) as string | null)) as { owner: string[] }).owner;
  const check = (id: string, prompt: string) => {
    expect(prompt).toContain(words); expect(prompt).not.toContain(grant);
    expect(owner(id).filter(x => x === words)).toHaveLength(1); expect(owner(id)).not.toContain(grant);
    expect(ownerWords(f.ledger, id)).toContain(words); expect(ownerWords(f.ledger, id)).not.toContain(grant);
  };

  const b = (await f.takeover({ ticket_id: a, worker: 'other' })).ticket_id;
  check(b, (await f.start()).prompt);
  await f.finish(b, 'max_tokens', '');
  const c = (await f.takeover({ ticket_id: b, worker: 'fake' })).ticket_id;
  expect(c).not.toBe(b);
  check(c, (await f.start()).prompt);
});

it('不带仓库的失败单接着做：同一个工人在原目录里接着做，交接包列出上一单留下的文件', async () => {
  const f = fixture();
  const a = await f.dispatchOk({ title: '调研', goal: '写成文档' });
  const ia = await f.start(); writeFileSync(join(ia.cwd, '草稿.md'), '前半'); await f.finish(a, 'max_tokens', '');
  expect(f.tickets.get(a)?.outcome).toBe('failed');
  const r = await f.takeover({ ticket_id: a, worker: 'fake' });
  expect(r.ok).toBe(true);
  expect(f.mandate(r.ticket_id)).toMatchObject({ task_dir: ia.cwd, continue_from: { ticket_id: a, dir: ia.cwd, worker: 'fake' } });
  const ib = await f.start();
  expect(ib.cwd).toBe(ia.cwd);
  expect(ib.prompt).toContain(join(ia.cwd, '草稿.md'));
  expect(ib.prompt).toContain('这单接手「调研」');
});

it('dispatch_task 的 continue_from 接不带仓库的单：在那单的目录里接着做；inputs 收没做成但留下文件的单', async () => {
  const f = fixture();
  const a = await f.dispatchOk({ title: '初稿', goal: '写' });
  const ia = await f.start(); writeFileSync(join(ia.cwd, '初稿.md'), 'x'); await f.finish(a);
  const b = await f.dispatchOk({ title: '续写', goal: '接着写', continue_from: a });
  expect(f.mandate(b)).toMatchObject({ task_dir: ia.cwd, continue_from: { ticket_id: a, dir: ia.cwd } });
  expect(f.mandate(b).continue_from).not.toHaveProperty('worker');
  await f.start(); await f.finish(b, 'max_tokens', '');
  const c = await f.dispatchOk({ title: '用它', goal: '拿来用', inputs: [b] });
  expect((f.mandate(c).inputs as { files: string[] }[])[0]?.files).toContain(join(ia.cwd, '初稿.md'));
});

it('做完的单、没有的票不走接手', async () => {
  const f = fixture();
  const a = await f.dispatchOk({ title: '做完', goal: 'g', repo: f.repo });
  const input = await f.start(); commitFile(input.cwd, 'a.txt', 'a', 'A'); await f.finish(a);
  expect(await f.takeover({ ticket_id: a, worker: 'other' })).toMatchObject({ ok: false, code: 'takeover_not_failed' });
  expect(await f.takeover({ ticket_id: 'tkt-nope' })).toMatchObject({ ok: false, code: 'takeover_unknown' });
});

it('元推荐接手人：跟原来不同、现在能派、不同家的优先，带一句理由；元没点名时用它', async () => {
  const f = fixture();
  const ctx = { ledger: f.ledger, env: {}, apiModels };
  expect(recommendWorker(ctx, f.workers, new Date(), 'fake')).toMatchObject({ worker: 'sub', why: expect.stringContaining('和 Claude Code 不是一家') });
  expect(recommendWorker(ctx, f.workers, new Date(), 'sub')?.worker).toBe('fake');
  const { a } = await repoFailed(f);
  const r = await f.takeover({ ticket_id: a });
  expect(f.tickets.latest(r.ticket_id)?.worker).toBe('sub');
});

it('看板：能选的工人（推荐在前、原来那个续做）、交出去、详情对话流在换人处有分隔', async () => {
  const f = m3(); await f.auth();
  const a = f.latest();
  f.ledger.db.prepare("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES(?,?,?,?)").run(a.id, 'message_chunk', JSON.stringify({ content: { text: '原来那个说的' } }), '2026-12-01T00:00:00Z');
  f.ledger.db.prepare("UPDATE assignments SET status='failed',error='工人进程崩了' WHERE id=?").run(a.id);
  f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='failed' WHERE id=?").run(f.ticket.id);
  const choices = await (await f.req(`/api/tasks/${f.ticket.id}/takeover`)).json() as TakeoverResponse;
  expect(choices).toEqual({ worker: 'fake', reason: '工人进程崩了', options: [{ worker: 'fake', same: true }] });
  expect((await f.req(`/api/tasks/${f.ticket.id}/takeover`, { worker: 'nobody' })).status).toBe(400);
  const res = await f.req(`/api/tasks/${f.ticket.id}/takeover`, { worker: 'fake' });
  expect(res.status).toBe(202);
  const { ticket_id: b } = await res.json() as { ticket_id: string };
  expect((await f.req(`/api/tasks/${f.ticket.id}/takeover`)).status).toBe(409);
  const body = await (await f.req(`/api/ui/tasks/${b}/transcript`)).json() as TaskTranscriptResponse;
  expect(body.entries.map(e => e.kind === 'said' ? e.text : '')).toContain('原来那个说的');
  expect(body.handovers).toEqual([{ at: present(f.tickets.get(b)).created_at, from: f.ticket.id, worker: 'fake', next: 'fake', reason: '工人进程崩了' }]);
  rmSync(ticketTmpPath(b), { recursive: true, force: true });
});

it('换人接手必须保留原票派工指定的核实下限', async () => {
  const f = fixture();
  const a = await f.dispatchOk({ title: '高风险修复', goal: '按原标准核实', repo: f.repo, verify_level: 4 });
  await f.start(); await f.finish(a, 'max_tokens', '');
  const b = await f.takeover({ ticket_id: a, worker: 'other' });
  expect(b.ok).toBe(true);
  expect(f.mandate(a).verify_level).toBe(4);
  expect(f.mandate(b.ticket_id).verify_level).toBe(4);
});

// ---- 撞限额停在「等你」的单：在原票里换人 ----
const LIMIT = "You've hit your 5-hour limit · resets 5:10am (Asia/Shanghai)";
// 早过了重置时间，而且后来的那轮也早就开工了。
const LATER = new Date(Date.now() + 3 * 86_400_000);
const quotaCards = (f: ReturnType<typeof fixture>) => listInbox(f.ledger).filter(i => (i.body as { type?: string }).type === 'worker_quota');
const plainAssignments = (f: ReturnType<typeof fixture>, id: string) => f.ledger.db.prepare('SELECT worker, status FROM assignments WHERE ticket_id=? ORDER BY rowid').all(id);

it('撞限额停下的单换人：还是同一张票、同一个目录和分支，额度卡收起，新工人拿到交接包，到点不再叫醒原来那个', async () => {
  const f = fixture();
  const a = await f.dispatchOk({ title: '第一单', goal: '先做', repo: f.repo });
  const ia = await f.start(); commitFile(ia.cwd, 'a.txt', 'a', 'A 的提交'); writeFileSync(join(ia.cwd, 'wip.txt'), '半截');
  f.ledger.db.prepare("INSERT INTO steers(id,ticket_id,source,text,router_text,status,assignment_id,created_at,op_id) VALUES('s1',?,'card','按钮要圆角',NULL,'adopted',?,'2026-12-26','op-s1')").run(a, present(f.tickets.latest(a)).id);
  await f.hitQuota(a, LIMIT);
  expect(quotaCards(f)).toHaveLength(1);
  const before = f.session(a); const tickets = f.count();

  const r = await f.takeover({ ticket_id: a, worker: 'other' });
  expect(r).toMatchObject({ ok: true, ticket_id: a });
  expect(r.text).toContain('换 other 在同一单里接着做');
  expect(f.count()).toBe(tickets);
  expect(f.tickets.list().map(v => v.id)).toEqual([a]);
  expect(quotaCards(f)).toHaveLength(0);
  expect(plainAssignments(f, a)).toEqual([{ worker: 'fake', status: 'completed' }, { worker: 'other', status: 'queued' }]);
  // 到点了，新工人还没开工、正在做、做完，都不会再续原来那个。
  expect(f.runner.resumeQuota(LATER)).toEqual([]);

  const ib = await f.start();
  expect(ib.cwd).toBe(ia.cwd); expect(ib.externalId).toBeUndefined();
  expect(f.session(a)).toMatchObject({ cwd: before.cwd, branch: before.branch, baseline: before.baseline });
  for (const part of ['这单做到一半换你接着做', '上一个工人：fake', '工人额度用完', 'A 的提交', 'wip.txt', '就在你的工作目录里', '按钮要圆角']) expect(ib.prompt).toContain(part);
  expect(f.runner.resumeQuota(LATER)).toEqual([]);
  git(ib.cwd, ['add', 'wip.txt']); commitFile(ib.cwd, 'b.txt', 'b', 'B 的提交'); await f.finish(a);
  expect(f.tickets.get(a)).toMatchObject({ status: 'ended', outcome: 'done' });
  expect(f.runner.resumeQuota(LATER)).toEqual([]);
  expect(plainAssignments(f, a)).toHaveLength(2);
});

it('没点名就换给推荐的那个；不带仓库的在原目录里接着做；主人在卡上选过「等待」也能再换', async () => {
  const f = fixture();
  const a = await f.dispatchOk({ title: '调研', goal: '写成文档' });
  const ia = await f.start(); writeFileSync(join(ia.cwd, '草稿.md'), '前半'); await f.hitQuota(a, LIMIT);
  f.ledger.db.prepare("UPDATE inbox_items SET status='resolved' WHERE id LIKE 'worker-quota:%'").run();
  expect(await f.takeover({ ticket_id: a })).toMatchObject({ ok: true, ticket_id: a, worker: 'sub' });
  const ib = await f.start();
  expect(ib.cwd).toBe(ia.cwd); expect(ib.prompt).toContain('草稿.md');
});

it('换过去的工人也撞限额：出它自己的卡，还能再换，交接包换成最新的', async () => {
  const f = fixture();
  const a = await f.dispatchOk({ title: '第一单', goal: '先做', repo: f.repo });
  await f.start(); await f.hitQuota(a, LIMIT);
  await f.takeover({ ticket_id: a, worker: 'other' });
  await f.start(); await f.hitQuota(a, LIMIT);
  expect(quotaCards(f).map(i => i.id)).toEqual([`worker-quota:${present(f.tickets.latest(a)).id}`]);
  expect(await f.takeover({ ticket_id: a, worker: 'sub' })).toMatchObject({ ok: true, ticket_id: a });
  const ic = await f.start();
  expect(ic.prompt).toContain('上一个工人：other'); expect(ic.prompt).not.toContain('上一个工人：fake');
});

it('换给原来那个不算换人：不动票，说清怎么办，到点照旧自己续', async () => {
  const f = fixture();
  const a = await f.dispatchOk({ title: '第一单', goal: '先做', repo: f.repo });
  await f.start(); await f.hitQuota(a, LIMIT);
  expect(await f.takeover({ ticket_id: a, worker: 'fake' })).toMatchObject({ ok: false, code: 'takeover_same_worker' });
  expect(quotaCards(f)).toHaveLength(1);
  expect(f.runner.resumeQuota(LATER)).toEqual([a]);
});

it('换了人以后这单又失败、再接手：新票只带失败那次的交接包，不带换人时那份旧的', async () => {
  const f = fixture();
  const a = await f.dispatchOk({ title: '第一单', goal: '先做', repo: f.repo });
  await f.start(); await f.hitQuota(a, LIMIT);
  await f.takeover({ ticket_id: a, worker: 'other' });
  await f.start(); await f.finish(a, 'max_tokens', '');
  const b = await f.takeover({ ticket_id: a, worker: 'sub' });
  expect(b.ok).toBe(true); expect(b.ticket_id).not.toBe(a);
  const input = await f.start();
  expect(input.prompt).toContain('上一个工人：other'); expect(input.prompt).not.toContain('这单做到一半换你接着做');
});

it('带仓库的单：做法小结记进派工事实，结果和汇报里没有那一行', async () => {
  const f = fixture();
  const id = await f.dispatchOk({ title: '带小结', goal: '做', repo: f.repo });
  const input = await f.start();
  expect(input.prompt).toContain('YUAN_NOTES');
  commitFile(input.cwd, 'a.txt', 'a', '提交');
  await f.finish(id, 'end_turn', '改好了。\nYUAN_NOTES: ["测试要单独跑"]');
  const body = (f.ledger.db.prepare("SELECT body FROM inbound WHERE source='worker' AND ticket_id=?").get(id) as { body: string }).body;
  const { notes, ...rest } = JSON.parse(body) as { notes: string[] };
  expect(notes).toEqual(['测试要单独跑']);
  expect(JSON.stringify(rest)).not.toContain('测试要单独跑');
  stageReports(f.ledger, Date.now());
  const told = JSON.stringify(f.ledger.db.prepare("SELECT body FROM inbound WHERE source='report'").all());
  expect(told).toContain('改好了');
  expect(told).not.toContain('测试要单独跑');
});

// 撞额度停下后元自己换人：汇报叫醒元的真一轮。
const WEEKLY = "You've hit your weekly limit · resets Nov 10 at 3am";
const NOT_SWITCHABLE = '这一轮只能换停在额度上、还没换过人的那单';
type F = ReturnType<typeof fixture>;
function rig(f: F) {
  const llm = startInProcessFakeLLM(); const config = testConfig(f.d, llm.baseUrl); const hub = new StreamHub();
  const yuan = new Yuan({ dataDir: f.d, config, ledger: f.ledger, writer: f.writer, workers: f.workers, env: { HOME: f.d, YUAN_TEST_KEY: 'fake' }, emit: e => hub.publish(e) });
  cleanup.push(async () => { hub.close(); await yuan.close(); await llm.close(); });
  const report = async (now = Date.now()) => { await yuan.report(now); await yuan.settled(); };
  const say = async (text: string) => {
    const app = createHttpApp({ dataDir: f.d, config, ledger: f.ledger, writer: f.writer, yuan, hub, port: () => 8765 });
    const client = await boardClient(f.d, 8765, (url, init) => app.request(url, init));
    expect((await client('/api/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) })).status).toBe(202);
    await yuan.settled();
  };
  const request = (i: number) => JSON.stringify(llm.requests[i]);
  return { llm, report, say, request };
}
const swap = (ticketId: string, worker: string) => ({ text: '', toolCalls: [{ name: 'takeover_task', arguments: { ticket_id: ticketId, worker } }] });
async function limited(f: F, args: Record<string, unknown> = {}) {
  const id = await f.dispatchOk({ title: '查资料', goal: '写成文档', ...args });
  await f.start(); await f.hitQuota(id, WEEKLY);
  return id;
}
const rounds = (f: F, id: string) => f.ledger.db.prepare('SELECT worker,status FROM assignments WHERE ticket_id=? ORDER BY rowid').all(id) as { worker: string; status: string }[];
const openQuotaCards = (f: F) => listInbox(f.ledger).filter(i => (i.body as { type?: string }).type === 'worker_quota');

it('撞额度停下：汇报叫醒元，元换给能派的，原票里换了人接着做、额度卡收了', async () => {
  const f = fixture(); const id = await limited(f); const r = rig(f);
  r.llm.plan.push(swap(id, 'other'), { text: '换 other 接着做了。' });
  expect(openQuotaCards(f)).toHaveLength(1);
  await r.report();
  expect(r.request(0)).toMatch(/停在 [^」]{1,30} 的额度上/);
  expect(rounds(f, id)).toEqual([{ worker: 'fake', status: 'completed' }, { worker: 'other', status: 'queued' }]);
  expect(f.tickets.get(id)?.status).toBe('running');
  expect(f.count()).toBe(1);
  expect(openQuotaCards(f)).toHaveLength(0);
  await f.start(); await f.finish(id);
  expect(f.tickets.get(id)).toMatchObject({ outcome: 'done' });
});

it('换过一次的单又撞额度：不再自动换，只报一声', async () => {
  const f = fixture(); const id = await limited(f); const r = rig(f);
  r.llm.plan.push(swap(id, 'other'), { text: '换了。' });
  await r.report();
  await f.start(); await f.hitQuota(id, WEEKLY);
  const before = r.llm.requests.length;
  r.llm.plan.push({ text: '又停在额度上了。' });
  await r.report(Date.now() + 20 * 60_000);
  expect(r.request(before)).not.toMatch(/停在 [^」]{1,30} 的额度上，/);
  expect(rounds(f, id).map(a => a.worker)).toEqual(['fake', 'other']);
  expect(f.tickets.get(id)?.status).toBe('waiting_user');
  expect(openQuotaCards(f)).toHaveLength(1);
});

it('主人点名要这个工人的单撞额度：不叫元换，挂着等', async () => {
  const f = fixture(); const id = await limited(f, { keep_worker: true }); const r = rig(f);
  r.llm.plan.push({ text: '停在额度上。' });
  await r.report();
  expect(r.request(0)).not.toContain(`ticket_id ${id}`);
  expect(rounds(f, id)).toHaveLength(1);
  expect(openQuotaCards(f)).toHaveLength(1);
});

it.each([
  ['按量付费的', 'sub', 'sub 按量付费，会花主人的钱，他开口才能换给它'],
  ['停下的那个', 'fake', 'fake 就是停下的那个'],
])('自己换人换到%s：被拒并说清原因，单还停着', async (_name, to, why) => {
  const f = fixture(); const id = await limited(f); const r = rig(f);
  r.llm.plan.push(swap(id, to), { text: '停着。' });
  await r.report();
  expect(r.request(1)).toContain(why);
  expect(rounds(f, id)).toHaveLength(1);
  expect(openQuotaCards(f)).toHaveLength(1);
});

it('自己换人的那种轮里动别的单：被拒', async () => {
  const f = fixture();
  const failed = await f.dispatchOk({ title: '另一单', goal: 'g' });
  await f.start(); await f.finish(failed, 'max_tokens', '');
  const id = await limited(f); const r = rig(f);
  r.llm.plan.push(swap(failed, 'other'), { text: '好。' });
  await r.report();
  expect(r.request(1)).toContain(NOT_SWITCHABLE);
  expect(f.count()).toBe(2);
  expect(rounds(f, id)).toHaveLength(1);
});

it('主人开口换人：按量付费的也照换', async () => {
  const f = fixture(); const id = await limited(f); const r = rig(f);
  r.llm.plan.push({ text: '停在额度上。' });
  await r.report();
  r.llm.plan.push(swap(id, 'sub'), { text: '换给 sub 了。' });
  await r.say('换 sub 接着做');
  expect(rounds(f, id).map(a => a.worker)).toEqual(['fake', 'sub']);
  expect(f.tickets.get(id)?.status).toBe('running');
});

it('周额度也用完：告诉主人的是晚的那个时间，到早的那个点也不续', async () => {
  const f = fixture(); const id = await f.dispatchOk({ title: '查资料', goal: '写成文档' });
  await f.start(); const week = Date.now() + 4 * 86_400_000;
  quotaSample(f.ledger, { who: 'brain:claude', window: 'seven_day', windowMins: 10080, usedPct: 99, resetsAt: new Date(week).toISOString() });
  await f.hitQuota(id, "You've hit your 5-hour limit");
  const r = rig(f); r.llm.plan.push({ text: '停着。' });
  await r.report();
  expect(r.request(0)).toContain(`约 ${localWhen(new Date(week), 'Asia/Shanghai')} 恢复`);
  expect(f.runner.resumeQuota(new Date(Date.now() + 6 * 3_600_000))).toEqual([]);
  expect(f.runner.resumeQuota(new Date(week + 120_000))).toEqual([id]);
});

it('主人换过的人再撞额度：元不自己换走', async () => {
  const f = fixture(); const id = await limited(f); const r = rig(f);
  r.llm.plan.push({ text: '停在额度上。' });
  await r.report();
  r.llm.plan.push(swap(id, 'sub'), { text: '换给 sub 了。' });
  await r.say('换 sub 接着做');
  expect(f.mandate(id).keep_worker).toBe(true);
  await f.start(); await f.hitQuota(id, WEEKLY);
  const before = r.llm.requests.length; r.llm.plan.push({ text: '又停了。' });
  await r.report(Date.now() + 20 * 60_000);
  expect(r.request(before)).not.toContain(`ticket_id ${id}`);
  expect(rounds(f, id).map(a => a.worker)).toEqual(['fake', 'sub']);
});

it('元自己换的不算主人定的；主人让另开的接手票算', async () => {
  const f = fixture(); const id = await limited(f); const r = rig(f);
  r.llm.plan.push(swap(id, 'other'), { text: '换了。' });
  await r.report();
  expect(f.mandate(id).keep_worker).toBeUndefined();
  const failed = await f.dispatchOk({ title: '另一单', goal: 'g', worker: 'other' });
  f.tickets.cancel('c1', failed); f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='cancelled' WHERE id=?").run(failed);
  const next = await f.takeover({ ticket_id: failed, worker: 'sub' });
  expect(next.ticket_id).not.toBe(failed);
  expect(f.mandate(next.ticket_id).keep_worker).toBe(true);
});
