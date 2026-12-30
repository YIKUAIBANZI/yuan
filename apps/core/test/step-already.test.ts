// 目标本来就已经成立的那一步（重复验收、停一个已结束的任务）：步骤条上不是红色的「失败」。
import { expect, it, vi } from 'vitest';
import { stepSummary, stepSummaryParts, type AgentStep } from '@yuan/shared';
import { listActivities } from '../src/activities/view.ts';
import { createHttpApp, StreamHub } from '../src/http/server.ts';
import { Tickets } from '../src/ledger/tickets.ts';
import { yuanFixture } from './agent-helpers.ts';
import { assign, boot, call as botCall, job, make, replied, route, task, until } from './bots-assign-rig.ts';
import { boardClient, present, testWorkers } from './helpers.ts';

vi.setConfig({ testTimeout: 60_000 });

// ── 汇总那一句 ──
type Step = Parameters<typeof stepSummaryParts>[0][number];
const accept = (status: 'done' | 'failed', verb?: string): Step => ({ tool: 'accept_task', title: '对账', status, ...(verb && { verb }) });
const again = accept('done', '已验收过');
const tones = (steps: Step[]) => stepSummaryParts(steps).map((p) => p.tone);

it('只有一步重复验收：「1 个任务已验收过」，没有红色', () => {
  expect(stepSummary([again])).toBe('1 个任务已验收过');
  expect(tones([again])).not.toContain('bad');
});

it('一步真验收、一步重复验收：两段分开数', () => {
  expect(stepSummary([accept('done', '验收'), again])).toBe('验收了 1 个任务 · 1 个任务已验收过');
  expect(tones([accept('done', '验收'), again])).not.toContain('bad');
});

it('真失败的照旧标红', () => {
  expect(stepSummary([accept('failed', '验收')])).toBe('验收了 1 个任务，失败');
  expect(tones([accept('failed', '验收')])).toContain('bad');
});

it('停一个已结束的任务：「1 个任务已结束」', () => {
  const steps: Step[] = [{ tool: 'cancel_task', title: '对账', status: 'done', verb: '已结束' }];
  expect(stepSummary(steps)).toBe('1 个任务已结束');
  expect(tones(steps)).not.toContain('bad');
});

it('不带 verb 的旧调用结果不变', () => {
  expect(stepSummary([accept('done')])).toBe('验收了 1 个任务');
  expect(stepSummary([accept('failed')])).toBe('验收了 1 个任务，失败');
});

// ── 走真工具：元的一轮里调工具，看落下的那一行步骤 ──
type Row = { tool: string; verb: string; title: string; status: string };
const stepRows = (f: ReturnType<typeof yuanFixture>) => f.ledger.db.prepare('SELECT tool,verb,title,status FROM agent_steps ORDER BY rowid').all() as Row[];
const call = (name: string, args: Record<string, unknown>) => ({ text: '', toolCalls: [{ name, arguments: args }] });
const insertTicket = (db: ReturnType<typeof yuanFixture>['ledger']['db'], id: string, title: string, accepted = false) =>
  db.prepare("INSERT INTO tickets (id,title,goal,status,outcome,mandate,created_at,updated_at,accepted_at) VALUES (?,?,'目标','ended','done','{}','x','x',?)")
    .run(id, title, accepted ? 'x' : null);
/** 任务类工具只在有工人表时给元。 */
const fixture = () => yuanFixture({ workers: testWorkers({ codex: { adapter: 'codex-acp', executable: 'bundled' } }) });
/** 主人说一句，元调一次工具再回话。 */
async function turn(f: ReturnType<typeof yuanFixture>, name: string, args: Record<string, unknown>, said = '收下吧') {
  f.fake.plan.push(call(name, args), { text: '好' });
  f.say(said); await f.yuan.settled();
}
/** 模型在工具之后那次请求里看到的工具结果。 */
const toolSaw = (f: ReturnType<typeof yuanFixture>) => JSON.stringify(f.body(f.fake.requests.length - 1).messages.filter((m) => m.role === 'tool'));
const stepEvents = (f: ReturnType<typeof yuanFixture>) => f.events.flatMap((e): AgentStep[] => (e.type === 'agent.step' ? [e.data] : []));

it('主人先在看板验收、元又调 accept_task：那一步是「已验收过」，模型照样收到 already_accepted', async () => {
  const f = fixture();
  insertTicket(f.ledger.db, 't1', '十月对账');
  const app = createHttpApp({ dataDir: f.dataDir, config: f.config, ledger: f.ledger, writer: f.writer, yuan: f.yuan, hub: new StreamHub(), port: () => 8765 });
  const client = await boardClient(f.dataDir, 8765, (url, init) => app.request(url, init));
  const post = (path: string, body: unknown) => client(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const { nonce } = await (await post('/api/privileged/nonces', { card_kind: 'accepted', card_id: 't1' })).json() as { nonce: string };
  expect((await post('/api/privileged/tasks/t1/accepted', { nonce, confirm_method: 'session_nonce' })).status).toBe(200);

  await turn(f, 'accept_task', { ticket_id: 't1', asked: '收下吧' });

  expect(stepRows(f)).toEqual([{ tool: 'accept_task', verb: '已验收过', title: '十月对账', status: 'done' }]);
  expect(stepEvents(f).map((s) => s.status)).toEqual(['running', 'done']);
  expect(stepEvents(f).at(-1)).toMatchObject({ verb: '已验收过', title: '十月对账', status: 'done' });
  expect(toolSaw(f)).toContain('already_accepted');
  expect(toolSaw(f)).toContain('\\"ok\\":false');
});

it.each([
  ['两张等验收又没指明', 'ambiguous', { asked: '收下吧' }],
  ['票号不存在', 'not_found', { ticket_id: 'nope', asked: '收下吧' }],
])('accept_task 的其他拒绝（%s）仍是失败，verb 不变', async (_name, code, args) => {
  const f = fixture();
  insertTicket(f.ledger.db, 't1', '任务一'); insertTicket(f.ledger.db, 't2', '任务二');
  await turn(f, 'accept_task', args);
  expect(toolSaw(f)).toContain(code);
  expect(stepRows(f)).toMatchObject([{ tool: 'accept_task', verb: '验收', status: 'failed' }]);
  expect(stepEvents(f).at(-1)).toMatchObject({ verb: '验收', status: 'failed' });
});

/** 一张工人票，assignment 和票停在指定的状态；结束了的先让元汇报掉。 */
async function workerTicket(f: ReturnType<typeof yuanFixture>, assignment: string, status: string, outcome: string | null) {
  const t = new Tickets(f.ledger).dispatch('setup', { title: '修脚本', goal: '修好', repo: f.dataDir, threadId: 'thr-main', worker: 'fake', nodeId: 'mac' });
  f.ledger.db.prepare('UPDATE assignments SET status=? WHERE ticket_id=?').run(assignment, t.id);
  f.ledger.db.prepare('UPDATE tickets SET status=?,outcome=? WHERE id=?').run(status, outcome, t.id);
  f.ledger.db.prepare('DELETE FROM effects').run();
  f.yuan.report(Date.now()); await f.yuan.settled();
  return t.id;
}

it.each([['completed', 'done'], ['stopped', 'cancelled'], ['failed', 'failed']])('停一张已经结束的工人票（%s）：「已结束」，不是失败', async (assignment, outcome) => {
  const f = fixture();
  const id = await workerTicket(f, assignment, 'ended', outcome);
  await turn(f, 'cancel_task', { ticket_id: id }, '那个停掉');
  expect(stepRows(f)).toEqual([{ tool: 'cancel_task', verb: '已结束', title: '修脚本', status: 'done' }]);
  expect(stepEvents(f).at(-1)).toMatchObject({ verb: '已结束', status: 'done' });
});

it('工人收尾了但票还没结束：不算「已结束」', async () => {
  const f = fixture();
  const id = await workerTicket(f, 'completed', 'running', null);
  await turn(f, 'cancel_task', { ticket_id: id }, '那个停掉');
  const [row] = stepRows(f);
  expect(row).toMatchObject({ tool: 'cancel_task', status: 'done' });
  expect(row?.verb).not.toBe('已结束');
  expect(toolSaw(f)).not.toContain('already');
});

it('停一张已经结束的 bot 票：「已结束」，不是失败', async () => {
  const r = await boot(); const R = route(r);
  await make(r);
  R.main.push(assign(job), { text: '交了' }, { text: '对完了' });
  R.bot('记账').push({ text: '对完了' });
  await r.say('让记账对账');
  await until(r, (t) => t.status === 'completed'); await replied(r, '对完了'); await r.idle('main');
  const id = present(await task(r)).id;
  R.main.push(botCall('cancel_task', { ticket_id: id }), { text: '早做完了' });
  await r.say('对账停掉'); await replied(r, '早做完了'); await r.idle('main');
  expect(r.sql("SELECT verb,title,status FROM agent_steps WHERE tool='cancel_task'")).toEqual([{ verb: '已结束', title: '对账', status: 'done' }]);
});

// ── 活动日志 ──
it('一件事里只做了重复验收：标题是「1 个任务已验收过」', async () => {
  const f = fixture();
  insertTicket(f.ledger.db, 't1', '十月对账', true);
  await turn(f, 'accept_task', { ticket_id: 't1', asked: '收下吧' });
  expect(listActivities(f.ledger, 'main').items[0]).toMatchObject({ title: '1 个任务已验收过', state: 'replied' });
});
