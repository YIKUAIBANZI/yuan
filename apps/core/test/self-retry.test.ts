// 工人汇报进来、核实没过：元看证据自己续一次，只能一次；没有核实卡、已续过的都不许动手。
import { expect, it } from 'vitest';
import { fixture } from './m3-fixture.ts';
import { testConfig } from './helpers.ts';
import { Yuan } from '../src/agent/yuan.ts';
import { snapshotRefs } from '../src/workers/refs-snapshot.ts';
import { listInbox } from '../src/ledger/inbox.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { present } from './helpers.ts';
import { recordReport } from '../src/ledger/reports.ts';
import { requestSteer } from '../src/ledger/steers.ts';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';

type F = ReturnType<typeof fixture>;
const PLAN = '没过的是 new_commit：补一次提交；改完按 new_commit 重验';
const BLOCKED = '这一轮只有外部数据，没有主人的话：只能查，不能动手。';

// 一单停在核实没过：留下 completion 卡。
function stuck(f: F) {
  const a = f.tickets.latest(f.ticket.id); if (!a) throw new Error('missing assignment');
  const round = `failed-round:${f.ticket.id}`;
  f.ledger.db.prepare("UPDATE tickets SET status='running',mandate=json_set(mandate,'$.completion',json('[\"new_commit\"]')) WHERE id=?").run(f.ticket.id);
  f.ledger.db.prepare("UPDATE assignments SET status='completed' WHERE id=?").run(a.id);
  f.ledger.db.prepare("UPDATE sessions SET cwd=?,branch='yuan/fake',external_id='fake' WHERE id=?").run(f.repo, a.session_id);
  f.tickets.event(a.id, 'refs_snapshot', snapshotRefs(f.repo));
  f.tickets.event(a.id, 'nudge', {});
  f.ledger.db.prepare("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES(?,?,?, 'fake','mac','completed')").run(round, f.ticket.id, a.session_id);
  f.ledger.db.prepare("INSERT INTO effects(id,op_id,kind,payload,status) VALUES(?,?,'resume',?,'done')").run(`nudge-${round}`, `nudge-${round}`, JSON.stringify({ assignmentId: round, nudge: 1 }));
  f.tickets.event(round, 'refs_snapshot', snapshotRefs(f.repo));
  f.runner.report(round, 'end_turn', '我已完成', 'final', { criteria: ['new_commit'], verification: [{ criterion: 'new_commit', status: 'fail', reason: '没有提交' }], test_output_tail: '', test_files_changed: [], git_status: '' });
  return listInbox(f.ledger).find(i => i.recovery?.ticket_id === f.ticket.id)?.id ?? 'missing-card';
}
// 停在核实那条汇报叫醒元；这一轮元想调 steer_task。
async function turn(f: F, calls: { name: string; arguments: Record<string, unknown> }[]) {
  const fake = startInProcessFakeLLM();
  fake.plan.push({ toolCalls: calls }, { text: '收到' });
  const yuan = new Yuan({ dataDir: f.d, config: testConfig(f.d, fake.baseUrl), ledger: f.ledger, writer: f.writer, workers: f.workers, env: { YUAN_TEST_KEY: 'fake' }, emit: () => {} });
  try {
    await yuan.report(Date.now()); await yuan.settled();
    return { first: JSON.stringify(fake.requests[0]), second: JSON.stringify(fake.requests[1]) };
  } finally { await yuan.close(); await fake.close(); }
}
const steers = (f: F) => f.ledger.db.prepare('SELECT op_id,text FROM steers').all() as { op_id: string; text: string }[];

const steerTool = (f: F, selfRetry?: () => Record<string, string>) => present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger: f.ledger, writer: f.writer, workers: f.workers, dataDir: f.d, deviceId: 'mac', turnId: 'turn-w', threadId: 'thr-main', wake: () => {}, updated: () => {}, ...(selfRetry && { selfRetry }) }).find(t => t.name === 'steer_task'));

it('steer_task 自己续：走卡的 steer，文字以元看了证据开头，只续这一次；点别的单不行', async () => {
  const f = fixture(); const id = stuck(f);
  const tool = steerTool(f, () => ({ [f.ticket.id]: id }));
  expect((await tool.execute('x', { ticket_id: 'other', text: PLAN })).details).toMatchObject({ ok: false, code: 'not_retryable' });
  expect(steers(f)).toHaveLength(0);
  expect((await tool.execute('a', { ticket_id: f.ticket.id, text: PLAN })).details).toMatchObject({ status: 'recorded', source: 'card' });
  expect(steers(f)).toHaveLength(1);
  expect(steers(f)[0]).toMatchObject({ op_id: `inbox-retry:${id}` });
  expect(steers(f)[0]?.text.startsWith('元看了核实证据，让你再改一次：')).toBe(true); expect(steers(f)[0]?.text).toContain(PLAN);
  expect(f.ledger.db.prepare('SELECT status FROM inbox_items WHERE id=?').get(id)).toEqual({ status: 'resolved' });
  // 同一张卡再续只回上一条，不会多补一句。
  await tool.execute('b', { ticket_id: f.ticket.id, text: '再来一次' });
  expect(steers(f)).toHaveLength(1);
});

it('核实没过、还没续过：元看证据续一次，补一句带元的方案，卡收口；同一轮再续被拦', async () => {
  const f = fixture(); const id = stuck(f);
  const { first, second } = await turn(f, [{ name: 'steer_task', arguments: { ticket_id: f.ticket.id, text: PLAN } }, { name: 'steer_task', arguments: { ticket_id: f.ticket.id, text: '再来一次' } }]);
  expect(first).toContain('停在核实没过');
  expect(steers(f)).toHaveLength(1);
  expect(steers(f)[0]).toMatchObject({ op_id: `inbox-retry:${id}` });
  expect(steers(f)[0]?.text.startsWith('元看了核实证据，让你再改一次：')).toBe(true); expect(steers(f)[0]?.text).toContain(PLAN);
  expect(f.ledger.db.prepare('SELECT status FROM inbox_items WHERE id=?').get(id)).toEqual({ status: 'resolved' });
  expect(second).toContain('not_retryable'); // 第二次：卡已收口，没有可续的了
});

it('已经续过的单：同一张卡也不许再动手', async () => {
  const f = fixture(); const id = stuck(f);
  requestSteer(f.ledger, { ticketId: f.ticket.id, text: '早先续过', source: 'card', op: 'inbox-retry:earlier' });
  // 续过之后工人重交、又停在核实：同一张卡重新开着，只是已经续过一次。
  f.ledger.db.prepare("UPDATE tickets SET status='waiting_user',outcome=NULL WHERE id=?").run(f.ticket.id);
  f.ledger.db.prepare('UPDATE inbox_items SET status=? WHERE id=?').run('open', id);
  const { first, second } = await turn(f, [{ name: 'steer_task', arguments: { ticket_id: f.ticket.id, text: PLAN } }]);
  expect(first).toContain('已经续过一次了');
  expect(second).toContain(BLOCKED);
  expect(steers(f).map(s => s.op_id)).toEqual(['inbox-retry:earlier']);
});

it('汇报的单没有核实卡：这一轮 steer_task 被拦，没有 Banz 的话不能动手', async () => {
  const f = fixture(); const fake = startInProcessFakeLLM();
  fake.plan.push({ toolCalls: [{ name: 'steer_task', arguments: { ticket_id: f.ticket.id, text: '顺手再改改' } }] }, { text: '做完了。' });
  const yuan = new Yuan({ dataDir: f.d, config: testConfig(f.d, fake.baseUrl), ledger: f.ledger, writer: f.writer, workers: f.workers, env: { YUAN_TEST_KEY: 'fake' }, emit: () => {} });
  try {
    f.ledger.db.prepare("UPDATE tickets SET status='ended',outcome='done' WHERE id=?").run(f.ticket.id);
    recordReport(f.ledger, `ticket:${f.ticket.id}:asg-1:ended:done`, f.ticket.id, 'done');
    await yuan.report(Date.now()); await yuan.settled();
    expect(JSON.stringify(fake.requests[1])).toContain(BLOCKED);
    expect(steers(f)).toHaveLength(0);
  } finally { await yuan.close(); await fake.close(); }
});
