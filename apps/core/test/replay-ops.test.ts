// 同一轮换大脑接手：工具整套重建，接手者的新调用不能撞上前一个 attempt 的幂等号。
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { replayHistory, replayTools } from '../src/agent/replay-tools.ts';
import type { YuanTool } from '../src/agent/types.ts';
import { estimateTokens } from '../src/memory/inject.ts';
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

// 接手者看到的本轮记录：先照真的路子把调用记进账本，再读出来。
type Content = Awaited<ReturnType<YuanTool['execute']>>['content'];
type Seen = { tool: string; args: unknown; result: string };
async function record(calls: { tool: string; args?: object; content?: Content; lost?: boolean }[]) {
  const tools = calls.map((c): YuanTool => ({ name: c.tool, label: c.tool, description: '', parameters: { type: 'object' },
    execute: async () => { if (c.lost) throw new Error('回执丢了'); return { content: c.content ?? [], details: {} }; } }));
  const wrapped = replayTools(ledger.db, turnId, tools, () => ({}));
  for (const [i, c] of calls.entries()) await wrapped[i]?.execute(`call-${i}`, c.args ?? {}).catch(() => {});
  const history = replayHistory(ledger.db, turnId) ?? '';
  return { history, seen: JSON.parse(history) as Seen[] };
}

it('换人接手：截图只说有几张，不带图片数据', async () => {
  const image = { type: 'image' as const, data: 'QUJD'.repeat(1000), mimeType: 'image/png' };
  const { history, seen } = await record([{ tool: 'screenshot', content: [{ type: 'text', text: '已截屏' }, image, image] }]);
  expect(seen[0]?.result).toBe('已截屏\n（有 2 张图，略）');
  expect(history).not.toContain('QUJD');
});

it('换人接手：超长的结果和参数截短，写明原有多少字', async () => {
  const body = '长'.repeat(5000);
  const { seen } = await record([{ tool: 'write', args: { body }, content: [{ type: 'text', text: body }] }]);
  expect(seen[0]?.result).toBe(`${'长'.repeat(1500)}…（截断，原有 5000 字）`);
  expect(seen[0]?.args).toContain(`（截断，原有 ${JSON.stringify({ body }).length} 字）`);
  expect(String(seen[0]?.args).length).toBeLessThan(1600);
});

it('换人接手：四十多次大结果，整份约两万 token；做过什么一条不少，最近的结果和没确认的那句都在', async () => {
  const calls = Array.from({ length: 45 }, (_, i) => ({ tool: `tool_${i}`, args: { n: i }, content: [{ type: 'text' as const, text: `结果${i}：${'长'.repeat(3000)}` }], lost: i === 0 }));
  const { history, seen } = await record(calls);
  // 上限按逐条估算累加，数组的括号逗号另算，留一点余量。
  expect(estimateTokens(history)).toBeLessThan(20_500);
  expect(seen.map((c) => c.tool)).toEqual(calls.map((c) => c.tool));
  expect(seen[0]?.result).toContain('结果未确认');
  expect(seen[1]?.result).toBe('结果略，已执行过');
  expect(seen.at(-1)?.result).toContain('结果44：长长');
});
