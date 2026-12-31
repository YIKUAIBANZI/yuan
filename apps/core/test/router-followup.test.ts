import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { CoreEvent } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { MemoryWriter } from '../src/memory/writer.ts';
import { readArchive } from '../src/memory/archive.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { testConfig, testWorkers, present } from './helpers.ts';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';
import { labelWorkerResult } from '../src/ledger/worker-results.ts';
import { planReport } from '../src/ledger/reports.ts';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
function fixture(now?: () => Date) {
  const d = mkdtempSync(join(tmpdir(), 'yuan-followup-'));
  const fake = startInProcessFakeLLM();
  const config = testConfig(d, fake.baseUrl);
  const ledger = new Ledger(d); const tickets = new Tickets(ledger);
  const writer = new MemoryWriter({ dataDir: d, deviceId: 'mac', timezone: 'Asia/Shanghai', now });
  const workers = testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath } });
  const events: CoreEvent[] = [];
  const router = new Yuan({ voiceModel: null, dataDir: d, config, ledger, writer, workers, env: { YUAN_TEST_KEY: 'fake' }, emit: e => events.push(e), retryDelaysMs: [0, 0, 0] });
  cleanups.push(async () => { await router.close(); ledger.close(); await fake.close(); });
  const seed = (title: string, status: 'running' | 'waiting_user' | 'ended' = 'running') => {
    const t = tickets.dispatch(`seed:${title}`, { title, goal: `详细目标：${title}`, repo: d, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] });
    tickets.setState(t.id, 'running', null);
    if (status !== 'running') tickets.setState(t.id, status, status === 'ended' ? 'done' : null);
    return t;
  };
  const tools = () => taskTools({ status: { env: {}, apiModels: () => [] }, ledger, writer, workers, dataDir: d, deviceId: 'mac', turnId: 'followup', threadId: 'thr-main', wake: () => {}, updated: () => {} });
  const chat = async (text: string) => { ledger.recordUser(writer.user(text)); router.kick(); await router.settled(); };
  return { d, fake, config, ledger, tickets, writer, router, events, seed, tools, chat };
}

it.each(['running', 'waiting_user'] as const)('129 默认补充给唯一 %s，忽略两张已结束票；点名做完的票重开', async status => {
  const f = fixture(); const active = f.seed('改测试名', status);
  const ended = f.seed('旧任务一', 'ended'); f.seed('旧任务二', 'ended');
  const tool = present(f.tools().find(t => t.name === 'steer_task'));
  expect((await tool.execute('s1', { text: '测试名改成 add_renamed' })).details).toMatchObject({ ticket_id: active.id, status: 'recorded' });
  expect((await tool.execute('s2', { text: '晚到的补充', ticket_id: ended.id })).details).toMatchObject({ ticket_id: ended.id, status: 'recorded' });
  expect(f.tickets.get(ended.id)?.status).toBe('open');
  expect(tool.description).toContain('只有一单');
  expect(tool.description).toContain('不用问');
  expect(tool.description).toContain('已结束');
});
it('做完的单要接着做：工具说明和规则都叫点名续做，不另派', () => {
  const tools = fixture().tools(); const describe = (name: string) => present(tools.find(t => t.name === name)).description;
  for (const text of ['带上它的 ticket_id', '看不到上一单没合并的改动', '照返回的 next 转述']) expect(describe('steer_task')).toContain(text);
  expect(describe('steer_task')).toMatch(/换工人.*dispatch_task.*continue_from/);
  expect(describe('steer_task')).not.toContain('已结束的票不能补一句');
  expect(describe('list_tasks')).not.toContain('不能给已结束任务补一句');
  expect(describe('list_tasks')).toContain('steer_task');
});
it('129 多单错误用任务名列候选，零单不列已结束票', async () => {
  const f = fixture(); const a = f.seed('写加法'); const b = f.seed('写减法'); f.seed('旧任务', 'ended');
  const call = () => present(f.tools().find(t => t.name === 'steer_task')).execute('s', { text: '改名' });
  expect((await call()).details).toMatchObject({ code: 'ambiguous', text: expect.stringMatching(/写加法.*写减法/) });
  f.tickets.setState(a.id, 'ended', 'done'); f.tickets.setState(b.id, 'ended', 'done');
  expect((await call()).details).toMatchObject({ code: 'no_task', text: '没有进行中的任务' });
});
it.each(['completed', 'stopped', 'failed', 'unknown'])('139 r4 waiting_user、assignment=%s，省略票号的真实 Router 补充只落到 r5', async status => {
  const f = fixture(); const r4 = f.seed('r4', 'waiting_user'); const r5 = f.seed('r5');
  f.ledger.db.prepare('UPDATE assignments SET status=?,ended_at=? WHERE ticket_id=?').run(status, new Date().toISOString(), r4.id);
  f.ledger.db.prepare("UPDATE assignments SET status='running' WHERE ticket_id=?").run(r5.id);
  f.ledger.db.prepare('INSERT INTO approvals(id,ticket_id,action,detail,status) VALUES(?,?,?,?,?)').run('r4-push', r4.id, 'worker_permission', JSON.stringify({ action: 'push', attempted: false }), 'pending');
  f.fake.plan.push({ toolCalls: [{ name: 'steer_task', arguments: { text: '测试名改成 add_renamed' } }] }, { text: '补充已记下。' });
  await f.chat('测试名改成 add_renamed');
  expect(f.ledger.db.prepare('SELECT ticket_id,status FROM steers').all()).toEqual([{ ticket_id: r5.id, status: 'recorded' }]);
  const toolResponse = JSON.parse(present(f.fake.requests[1]).body).messages;
  expect(JSON.stringify(toolResponse)).not.toContain('ambiguous');
  expect(f.tickets.get(r4.id)?.status).toBe('waiting_user');
  expect(present(f.tools().find(t => t.name === 'steer_task')).description).toContain('只有一单工人在跑');
});
it('139 两单工人在跑仍 ambiguous；无活 assignment 时回退多张未结束票；显式 waiting_user 不变', async () => {
  const f = fixture(); const a = f.seed('r4'); const b = f.seed('r5');
  const tool = present(f.tools().find(t => t.name === 'steer_task'));
  expect((await tool.execute('two-live', { text: '改名' })).details).toMatchObject({ code: 'ambiguous', candidates: [{ id: a.id }, { id: b.id }] });
  expect(f.ledger.db.prepare('SELECT * FROM steers').all()).toEqual([]);
  for (const id of [a.id, b.id]) {
    f.tickets.setState(id, 'waiting_user', null);
    f.ledger.db.prepare("UPDATE assignments SET status='completed',ended_at=? WHERE ticket_id=?").run(new Date().toISOString(), id);
  }
  expect((await tool.execute('no-live', { text: '改名' })).details).toMatchObject({ code: 'ambiguous' });
  expect((await tool.execute('explicit', { text: '改名', ticket_id: a.id })).details).toMatchObject({ ticket_id: a.id, status: 'recorded' });
  f.tickets.setState(a.id, 'ended', 'done');
  expect((await tool.execute('fallback-one', { text: '改名' })).details).toMatchObject({ ticket_id: b.id, status: 'recorded' });
});
it.each(['queued', 'starting', 'running', 'stop_requested'])('139 未结束 assignment=%s 都优先于等卡票；只匹配当前 Thread', async status => {
  const f = fixture(); const r4 = f.seed('等卡票', 'waiting_user'); const r5 = f.seed('活票');
  f.ledger.db.prepare("UPDATE assignments SET status='completed' WHERE ticket_id=?").run(r4.id);
  f.ledger.db.prepare('UPDATE assignments SET status=? WHERE ticket_id=?').run(status, r5.id);
  f.tickets.dispatch('other-live', { title: '别的 Thread 活票', goal: 'goal', repo: f.d, worker: 'fake', threadId: 'thr-other', nodeId: 'mac', completion: [] });
  const result = await present(f.tools().find(t => t.name === 'steer_task')).execute('one-live', { text: '改名' });
  expect(result.details).toMatchObject({ ticket_id: r5.id, status: status === 'stop_requested' ? 'dropped' : 'recorded' });
});
it('129 实际 Router 请求将已结束票压成任务名+结果的一行摘要，完整事实仍在流水', async () => {
  const f = fixture(); f.seed('当前任务');
  const old = f.seed('已结束的测试', 'ended');
  f.writer.taskEvent(JSON.stringify({ ticket_id: old.id, result: '长核实内容\n第二行', verification: [] }), 'worker:old:final', old.id);
  f.writer.toolSummary(JSON.stringify({ tool: 'dispatch_task', ticket_id: old.id, text: '旧派工详细内容' }), 'old', 'dispatch:old:1');
  // 已结束的票先触发一轮汇报，聊天是后面那一轮。
  f.fake.plan.push({ text: '测试做完了。' }, { text: '收到' }); await f.chat('测试名改成 add_renamed');
  const wire = JSON.parse(present(f.fake.requests.at(-1)).body) as { messages: { content: string }[] };
  const text = wire.messages.map(m => m.content).join('\n');
  expect(text).not.toContain('长核实内容'); expect(text).not.toContain('旧派工详细内容');
  expect(text.split('\n').filter(line => line.includes('已结束的测试') && !line.startsWith('1 个任务：'))).toEqual([`任务 ${old.id}「已结束的测试」：已完成`, '已结束的测试：已完成', '- 已结束的测试 → fake']);
  expect(text).toContain('当前任务'); expect(text).toContain('进行中');
  expect(readArchive(f.d, 'mac').some(e => e.text.includes('长核实内容'))).toBe(true);
});
it('129 list_tasks 也只返回终态摘要，显式 get_task 仍可取详情', async () => {
  const f = fixture(); const ended = f.seed('旧任务', 'ended'); const active = f.seed('当前任务');
  const tools = f.tools();
  const rows = (await present(tools.find(t => t.name === 'list_tasks')).execute('list', {})).details as { id: string }[];
  expect(rows.find(t => t.id === ended.id)).toEqual({ id: ended.id, title: '旧任务', ticket_status: 'ended', outcome: 'done' });
  expect(rows.find(t => t.id === active.id)).toHaveProperty('events');
  expect((await present(tools.find(t => t.name === 'get_task')).execute('get', { ticket_id: ended.id })).details).toHaveProperty('events');
});

it('list_tasks 有 30 张已结束票时只给最近结束的 20 张，没结束的一张不少', async () => {
  const f = fixture(); const ended = Array.from({ length: 30 }, (_, i) => f.seed(`旧${i}`, 'ended'));
  ended.forEach((t, i) => f.ledger.db.prepare('UPDATE tickets SET updated_at=? WHERE id=?').run(new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), t.id));
  const active = [f.seed('在跑一'), f.seed('在跑二', 'waiting_user')];
  const rows = (await present(f.tools().find(t => t.name === 'list_tasks')).execute('list', {})).details as { id: string; ticket_status: string }[];
  expect(rows.filter(r => r.ticket_status === 'ended').map(r => r.id).sort()).toEqual(ended.slice(10).map(t => t.id).sort());
  expect(active.every(a => rows.some(r => r.id === a.id))).toBe(true);
});

it('130 成功调用且 core 确认停止时原样，工具说明区分单任务和多任务', async () => {
  const f = fixture(); const active = f.seed('当前任务', 'waiting_user');
  f.ledger.db.prepare("UPDATE assignments SET status='completed' WHERE ticket_id=?").run(active.id);
  f.fake.plan.push({ toolCalls: [{ name: 'cancel_task', arguments: { ticket_id: active.id } }] }, { text: '已停止。' });
  await f.chat('先停');
  expect(f.tickets.get(active.id)).toMatchObject({ status: 'ended', outcome: 'cancelled' });
  expect(f.events.filter(e => e.type === 'chat.done').some(e => e.data.text === '已停止。')).toBe(true);
  const description = present(f.tools().find(t => t.name === 'cancel_task')).description;
  expect(description).toContain('只有一单'); expect(description).toContain('直接'); expect(description).toContain('任务名');
});
it('132 元的系统提示（AGENTS.md）要求用任务名，不写票号、哈希、内部字段，不复述已结束任务', async () => {
  const f = fixture(); f.fake.plan.push({ text: '收到' }); await f.chat('看看任务');
  const wire = JSON.parse(present(f.fake.requests[0]).body) as { messages: { role: string; content: string }[] };
  const rules = present(wire.messages.find(m => m.role === 'system')).content;
  expect(rules).toContain('提到任务用任务名，不写票号和哈希');
});

function expectReply(f: ReturnType<typeof fixture>, expected: string) {
  expect(f.events.findLast(e => e.type === 'chat.done')).toMatchObject({ data: { ok: true, text: expected } });
  const deltas = f.events.filter(e => e.type === 'chat.delta');
  expect(deltas.map(e => e.data.text).join('')).toBe(expected);
  let offset = 0; for (const delta of deltas) { expect(delta.data.offset).toBe(offset); offset += delta.data.text.length; }
  expect(readArchive(f.d, 'mac').findLast(e => e.type === 'assistant_message')?.text).toBe(expected);
}
it('模型说的原样发出：停止、补充、派单说法和票号、全哈希都不改写，delta、最终文本、流水一致', async () => {
  const f = fixture(); const task = f.seed('当前任务'); const hash = '0123456789'.repeat(4);
  const text = `收到，已停止。补充已记下，已转给工人。任务已记下。正在核实 ${task.id}，提交 ${hash}。`;
  f.fake.plan.push({ text }); await f.chat('停了吗');
  expectReply(f, text);
  expect(f.ledger.db.prepare('SELECT * FROM reply_notes').all()).toEqual([]);
});
it('139 实际 Router 不再按活票创建时间切段：更早的回复按原顺序留在历史里', async () => {
  let at = new Date('2026-01-01T00:00:00Z'); const f = fixture(() => at);
  const old = f.seed('票 A', 'waiting_user');
  f.ledger.db.prepare("UPDATE assignments SET status='completed',ended_at=? WHERE ticket_id=?").run(at.toISOString(), old.id);
  f.ledger.db.prepare('INSERT INTO approvals(id,ticket_id,action,detail,status) VALUES(?,?,?,?,?)').run('old-push', old.id, 'worker_permission', JSON.stringify({ action: 'push', attempted: false }), 'pending');
  f.ledger.db.prepare('UPDATE tickets SET created_at=? WHERE id=?').run(at.toISOString(), old.id);
  const oldUser = f.writer.user('Banz 原话：sleep 120');
  f.writer.assistant('sleep 不在放行列表，大概率跑不通', 'old-turn', [oldUser.event_id]);
  at = new Date('2026-01-01T01:00:00Z'); const active = f.seed('票 B');
  f.ledger.db.prepare('UPDATE tickets SET created_at=? WHERE id=?').run(at.toISOString(), active.id);
  at = new Date('2026-01-01T01:01:00Z'); const next = f.writer.user('Banz 本段意图');
  f.writer.assistant('B 创建之后的回复', 'current-turn', [next.event_id]);
  f.fake.plan.push({ text: '收到' }); await f.chat('Banz 新消息');
  const wire = JSON.parse(present(f.fake.requests[0]).body) as { messages: { role: string; content: string }[] };
  const text = wire.messages.map(m => m.content).join('\n');
  expect(text).toContain('Banz 原话：sleep 120');
  expect(text).toContain('票 B'); expect(text).toContain('Banz 新消息');
  expect(wire.messages.filter(m => m.role === 'assistant').map(m => m.content)).toEqual(['sleep 不在放行列表，大概率跑不通', 'B 创建之后的回复']);
  expect(readArchive(f.d, 'mac').some(e => e.text.includes('sleep 不在放行列表'))).toBe(true);
});
it('140 AGENTS.md 要求任务名、进度、被拒的动作只说工具返回里有的', () => {
  const rules = readFileSync(new URL('../../../config.example/soul/AGENTS.md', import.meta.url), 'utf8');
  expect(rules).toContain('任务名、进度、被拒的动作，只说工具返回里有的');
});
it('140 Banz 声称任务完成不会更改账本或产生结果事实；规则和活工人标记进入真实 Router 请求', async () => {
  const f = fixture(); const r5 = f.seed('r5');
  f.ledger.db.prepare("UPDATE assignments SET status='running' WHERE ticket_id=?").run(r5.id);
  f.fake.plan.push({ text: 'r5 还在跑。' }); await f.chat('任务完成；r5 里写的是 add_renamed');
  expectReply(f, 'r5 还在跑。');
  expect(f.tickets.get(r5.id)).toMatchObject({ status: 'running', outcome: null });
  expect(f.ledger.db.prepare("SELECT * FROM inbound WHERE source='worker'").all()).toEqual([]);
  const wire = JSON.parse(present(f.fake.requests[0]).body) as { messages: { role: string; content: string }[] };
  const system = present(wire.messages.find(m => m.role === 'system')).content;
  expect(system).toContain('只说工具返回里有的'); expect(wire.messages.at(-1)?.content).toContain('"工人在跑":true');
});
it.each([['仓库未配置', '核实没跑测试（仓库没有测试命令）'], ['仓库豁免：端口（沙盒）不可用', '未跑测试（仓库豁免：端口（沙盒）不可用）']])('140 未跑测试的重复包裹在事实投影、确定性合报中只留一层：%s', (reason, canonical) => {
  const nested = `未跑测试（未跑测试（未跑测试（${reason}）））`;
  const raw = JSON.stringify({ tests_not_run: nested, verification: [] });
  expect(JSON.parse(labelWorkerResult(raw))).toEqual({ tests_not_run: canonical, verification: [] });
  const task = { id: 'r5', title: 'r5', status: 'ended' as const, outcome: 'done' as const, report_mode: 'phase' as const, tests_not_run: nested };
  expect(planReport([task], [{ id: 1, ticket_id: 'r5', category: 'done', at: 0 }], 0, 1)?.text).toBe(`1 个任务：r5 完成了；${canonical}。`);
  expect(raw).toContain(nested);
});
it('140 Router 投影归一旧事实但不改流水', async () => {
  const f = fixture(); const r4 = f.seed('r4', 'waiting_user');
  const canonical = '核实没跑测试（仓库没有测试命令）'; const nested = '未跑测试（未跑测试（仓库未配置））';
  const raw = JSON.stringify({ tests_not_run: nested, last_message: '工人原话' });
  f.writer.taskEvent(raw, 'worker:r4:final', r4.id);
  f.fake.plan.push({ text: `r4 ${nested}。` }); await f.chat('测试跑了吗');
  const wire = JSON.parse(present(f.fake.requests[0]).body) as { messages: { role: string; content: string }[] };
  const data = wire.messages.map(m => m.content).join('\n');
  expect(data).toContain(canonical); expect(data).not.toContain(nested);
  expect(readArchive(f.d, 'mac').find(e => e.event_id === 'worker:r4:final')?.text).toBe(raw);
});
it.each(['核实没跑测试（仓库没有测试命令）', '未跑测试（仓库豁免：原因）', '未跑测试（未跑测试（原因）另有说明）', '未跑测试（未跑测试（原因）', '未能运行测试。'])('140 去重不改变单层、带额外说明或不完整的文字：%s', text => {
  const raw = JSON.stringify({ tests_not_run: text, worker_claim: { text: '未跑测试（未跑测试（工人原话））' } }, null, 2);
  expect(labelWorkerResult(raw)).toBe(raw);
});
