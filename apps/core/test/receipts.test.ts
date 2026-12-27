import { expect, it } from 'vitest';
import { Tickets } from '../src/ledger/tickets.ts';
import { receiptViews } from '../src/ledger/receipts.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { workersSchema } from '../src/workers/registry.ts';
import { memoryFixture } from './memory-fixture.ts';
import { present } from './helpers.ts';

it('指标11：三种回执由代码模板生成、与模型回复无关，状态变化读取时更新、跨thread隔离', async () => {
  const f = memoryFixture();
  const u = f.writer.user('给测试任务补一句，然后停下；记住中文'); f.ledger.recordUser(u);
  const t = new Tickets(f.ledger);
  const ticket = t.dispatch('setup', { title: '测试任务', goal: '测试', repo: f.dataDir, threadId: 'thr-main', worker: 'fake', nodeId: 'mac' });
  const all = taskTools({ status: { env: {}, apiModels: () => [] }, ledger: f.ledger, writer: f.writer, workers: workersSchema.parse({ workers: {}, bash_allow: [] }), dataDir: f.dataDir, deviceId: 'mac', turnId: `turn-${u.event_id}`, threadId: 'thr-main', wake: () => {}, updated: () => {} });
  const steer = present(all.find(t => t.name === 'steer_task'));
  const stop = present(all.find(t => t.name === 'cancel_task'));
  await steer.execute('s', { ticket_id: ticket.id, text: '先写测试' });
  expect(receiptViews(f.ledger, f.dataDir, 'thr-main')[`turn-${u.event_id}`]?.[0]?.text).toBe('补充已记下');
  await stop.execute('c', { ticket_id: ticket.id });
  f.fake.plan.push({ toolCalls: [{ name: 'remember', arguments: { text: '默认中文' } }] }, { text: '后续按这个约定沟通。' });
  f.router.kick(); await f.router.settled();
  const views = receiptViews(f.ledger, f.dataDir, 'thr-main');
  expect(views[`turn-${u.event_id}`]?.map(v => v.kind)).toEqual(['steer', 'stop', 'remember']);
  expect(views[`turn-${u.event_id}`]?.[1]?.text).toBe('「测试任务」已请求停止，等工人确认');
  expect(views[`turn-${u.event_id}`]?.[2]?.text).toBe('已记住：默认中文（preferences.md）');
  expect(receiptViews(f.ledger, f.dataDir, 'thr-other')).toEqual({});
  const assignment = present(t.latest(ticket.id));
  t.transition(assignment.id, 'stopped'); t.setState(ticket.id, 'ended', 'cancelled');
  expect(receiptViews(f.ledger, f.dataDir, 'thr-main')[`turn-${u.event_id}`]?.[1]?.text).toBe('「测试任务」已确认停止');
  // 重放工具计数从1开始，唯一op不新增回执。
  const replay = taskTools({ status: { env: {}, apiModels: () => [] }, ledger: f.ledger, writer: f.writer, workers: workersSchema.parse({ workers: {}, bash_allow: [] }), dataDir: f.dataDir, deviceId: 'mac', turnId: `turn-${u.event_id}`, threadId: 'thr-main', wake: () => {}, updated: () => {} });
  await present(replay.find(t => t.name === 'steer_task')).execute('s2', { ticket_id: ticket.id, text: '先写测试' });
  await present(replay.find(t => t.name === 'cancel_task')).execute('c2', { ticket_id: ticket.id });
  expect(f.ledger.db.prepare('SELECT * FROM action_receipts').all()).toHaveLength(3);
});

it('真实Agent工具回合：FakeLLM同时调用三类动作，纯正文没有动作措辞仍各有一条回执', async () => {
  const f = memoryFixture(true); const tickets = new Tickets(f.ledger);
  const ticket = tickets.dispatch('setup', { title: '三类动作测试', goal: '测试', repo: f.dataDir, threadId: 'thr-main', worker: 'fake', nodeId: 'mac' });
  f.fake.plan.push({ toolCalls: [
    { name: 'steer_task', arguments: { ticket_id: ticket.id, text: '先补测试' } },
    { name: 'cancel_task', arguments: { ticket_id: ticket.id } },
    { name: 'remember', arguments: { text: '默认中文' } },
  ] }, { text: '后续沟通用中文。' });
  const src = await f.say('给任务补充测试再停下，记住默认中文');
  const views = receiptViews(f.ledger, f.dataDir, 'thr-main')[`turn-${src.event_id}`];
  expect(views?.map(v => v.kind)).toEqual(['steer', 'stop', 'remember']);
  expect(views?.[1]?.text).toBe('「三类动作测试」已请求停止，等工人确认');
  expect(views?.[2]?.text).toBe('已记住：默认中文（preferences.md）');
});

it('steer采用现有模板实时更新；失败工具不产生成功回执，stop重放不能换目标', async () => {
  const f = memoryFixture(); const tickets = new Tickets(f.ledger);
  const u = f.writer.user('原话'); f.ledger.recordUser(u);
  const setup = (n: number) => tickets.dispatch(`setup-${n}`, { title: `任务${n}`, goal: '测试', repo: f.dataDir, threadId: 'thr-main', worker: 'fake', nodeId: 'mac' });
  const first = setup(1); const second = setup(2);
  const make = () => taskTools({ status: { env: {}, apiModels: () => [] }, ledger: f.ledger, writer: f.writer, workers: workersSchema.parse({ workers: {}, bash_allow: [] }), dataDir: f.dataDir, deviceId: 'mac', turnId: `turn-${u.event_id}`, threadId: 'thr-main', wake: () => {}, updated: () => {} });
  const all = make();
  await present(all.find(t => t.name === 'steer_task')).execute('fail', { ticket_id: 'missing', text: '补充' });
  expect(f.ledger.db.prepare('SELECT * FROM action_receipts').all()).toEqual([]);
  await present(all.find(t => t.name === 'steer_task')).execute('ok', { ticket_id: first.id, text: '补充' });
  f.ledger.db.prepare("UPDATE steers SET status='adopted'").run();
  expect(receiptViews(f.ledger, f.dataDir, 'thr-main')[`turn-${u.event_id}`]?.[0]?.text).toBe('补充已记下 → 已转给工人 → 工人已采纳');
  await present(all.find(t => t.name === 'cancel_task')).execute('stop', { ticket_id: first.id });
  await present(make().find(t => t.name === 'cancel_task')).execute('replay', { ticket_id: first.id });
  expect(f.ledger.db.prepare("SELECT * FROM action_receipts WHERE kind='stop'").all()).toHaveLength(1);
  expect(tickets.latest(second.id)?.status).toBe('queued');
});
