// 同一轮换大脑接手：工具整套重建，接手者的新调用不能撞上前一个 attempt 的幂等号。
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { replayTools } from '../src/agent/replay-tools.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { assignTools } from '../src/bots/assign.ts';
import { insertBot } from '../src/bots/store.ts';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { git } from '../src/workers/worktree.ts';
import { testConfig, testWorkers } from './helpers.ts';

const turnId = 'turn-replay-ops';
let dir: string; let repo: string; let ledger: Ledger; let writer: MemoryWriter;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yuan-replay-ops-'));
  const config = testConfig(dir, 'http://127.0.0.1:1');
  ledger = new Ledger(dir); writer = new MemoryWriter({ dataDir: dir, deviceId: 'mac', timezone: config.timezone });
  repo = join(dir, 'repo'); mkdirSync(repo); git(repo, ['init']); git(repo, ['-c', 'user.name=Fake', '-c', 'user.email=fake@example.invalid', 'commit', '--allow-empty', '-m', 'base']);
});
afterEach(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });

const workers = () => testWorkers({ 'claude-code': { adapter: 'claude-agent-acp', executable: process.execPath } });
// 一个 attempt：工具整套重建，再经 replayTools 包一层，和 yuan.ts 的接法一致。
const attempt = (make: () => ReturnType<typeof taskTools>) => replayTools(ledger.db, turnId, make(), () => ({}));
const tasksAttempt = () => attempt(() => taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer, workers: workers(), dataDir: dir, deviceId: 'mac', turnId, threadId: 'thr-main', wake: vi.fn(), updated: vi.fn() }));
const run = async (tools: ReturnType<typeof attempt>, name: string, args: object) => {
  const tool = tools.find((t) => t.name === name); if (!tool) throw new Error(`no ${name}`);
  return (await tool.execute('call', args)).details as Record<string, unknown>;
};
const A = () => ({ title: '甲', goal: '补甲的测试', repo }); const B = () => ({ title: '乙', goal: '补乙的测试', repo });
const tickets = () => (ledger.db.prepare('SELECT id,title FROM tickets ORDER BY rowid').all() as { id: string; title: string }[]);

it('派工：换 attempt 后接手者重复派 A 得原票号，派参数不同的 B 得新票号', async () => {
  const first = await run(tasksAttempt(), 'dispatch_task', A());
  expect(first).toMatchObject({ ok: true });
  const second = tasksAttempt();
  expect(await run(second, 'dispatch_task', A())).toMatchObject({ ticket_id: first.ticket_id });
  const b = await run(second, 'dispatch_task', B());
  expect(b).toMatchObject({ ok: true });
  expect(b.ticket_id).not.toBe(first.ticket_id);
  expect(tickets().map((t) => t.title)).toEqual(['甲', '乙']);
});

it('停任务：换 attempt 后第二次 cancel 作用在它自己指的票上', async () => {
  const t = new Tickets(ledger);
  const one = t.dispatch('seed:1', { ...A(), worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac' });
  const two = t.dispatch('seed:2', { ...B(), worker: 'claude-code', threadId: 'thr-main', nodeId: 'mac' });
  const stopped = (id: string) => t.latest(id)?.status === 'stop_requested';
  await run(tasksAttempt(), 'cancel_task', { ticket_id: one.id });
  expect([stopped(one.id), stopped(two.id)]).toEqual([true, false]);
  await run(tasksAttempt(), 'cancel_task', { ticket_id: two.id });
  expect([stopped(one.id), stopped(two.id)]).toEqual([true, true]);
  expect((ledger.db.prepare("SELECT ref FROM action_receipts WHERE kind='stop' ORDER BY rowid").all() as { ref: string }[]).map((r) => r.ref)).toEqual([one.id, two.id]);
});

it('交给专岗：换 attempt 后重交同一份不新建，交不同的 B 另开一张票和一条 assign 来话', async () => {
  const bot = insertBot(ledger.db, { name: '记账', role: '记账的岗位。', skills: [], at: new Date().toISOString() });
  const job = { bot: bot.name, title: '对账', goal: '把十一月的账对一遍', deliverable: '一份差额清单', acceptance: ['列出每笔差额'] };
  const assignAttempt = () => attempt(() => assignTools({ ledger, writer, dataDir: dir, deviceId: 'mac', turnId, threadId: 'thr-main', via: () => 'web', srcEventIds: () => [], changed: vi.fn() }) as ReturnType<typeof taskTools>);
  await run(assignAttempt(), 'assign_bot', job);
  const second = assignAttempt();
  await run(second, 'assign_bot', job);
  expect(tickets()).toHaveLength(1);
  await run(second, 'assign_bot', { ...job, title: '记一笔', goal: '记一笔午饭' });
  const rows = tickets();
  expect(rows.map((t) => t.title)).toEqual(['对账', '记一笔']);
  const inbound = (ledger.db.prepare("SELECT id FROM inbound WHERE source='assign' ORDER BY rowid").all() as { id: string }[]).map((r) => r.id);
  expect(inbound).toEqual(rows.map((t) => `assign:${t.id}`));
});
