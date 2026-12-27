// 主人在聊天里明说收下：accept_task 的收与拒，和汇报消息上带的票。
import { describe, expect, it } from 'vitest';
import type { MessagesResponse } from '@yuan/shared';
import { stageReports } from '../src/ledger/reports.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { createHttpApp, StreamHub } from '../src/http/server.ts';
import { yuanFixture } from './agent-helpers.ts';
import { boardClient, present, testWorkers } from './helpers.ts';

type Outcome = { ok: boolean; code?: string; reason?: string; text?: string; ticket_id?: string; doubt?: boolean };

function rig() {
  const f = yuanFixture();
  const db = f.ledger.db;
  const workers = testWorkers({ codex: { adapter: 'codex-acp', executable: 'bundled' } });
  let n = 0;
  const ticket = (id: string, status: string, outcome: string | null = null, extra: { accepted?: boolean; discarded?: boolean } = {}) =>
    db.prepare('INSERT INTO tickets (id,title,goal,status,outcome,mandate,created_at,updated_at,accepted_at,branch_discarded_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id, `任务${id}`, '目标', status, outcome, '{}', 'x', 'x', extra.accepted ? 'x' : null, extra.discarded ? 'x' : null);
  const assignment = (ticketId: string) => {
    const id = `as-${ticketId}`;
    db.prepare("INSERT INTO assignments (id,ticket_id,session_id,worker,node_id,status) VALUES (?,?,'s1','codex','mac','completed')").run(id, ticketId);
    return id;
  };
  const doubt = (id: string) => {
    ticket(id, 'waiting_user'); const a = assignment(id);
    db.prepare("INSERT INTO inbox_items (id,kind,ref_id,body,status,created_at) VALUES (?,'completion',?,?,'open','x')").run(`completion:${a}`, id, JSON.stringify({ type: 'completion_failed', assignment_id: a }));
    return a;
  };
  /** 主人在这一轮说了 said，元调 accept_task。 */
  const accept = async (said: string, args: Record<string, unknown>) => {
    const turnId = `turn-${++n}`;
    db.prepare("INSERT INTO inbound (id,source,thread_id,body,processed,created_at,turn_id) VALUES (?,'chat','thr-main',?,1,'x',?)").run(`in-${n}`, said, turnId);
    const tool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger: f.ledger, writer: f.writer, workers, dataDir: f.dataDir, deviceId: 'mac', turnId, threadId: 'thr-main', wake() {}, updated() {} }).find(t => t.name === 'accept_task'));
    return { turnId, out: (await tool.execute('call', args)).details as Outcome };
  };
  const row = (id: string) => db.prepare('SELECT status,outcome,accepted_at,accepted_session FROM tickets WHERE id=?').get(id) as { status: string; outcome: string | null; accepted_at: string | null; accepted_session: string | null };
  const audits = () => db.prepare("SELECT a.action,a.actor_session,a.target_id,d.detail FROM board_audit a JOIN board_audit_details d ON d.audit_id=a.id WHERE a.action='task.accept'").all() as { action: string; actor_session: string; target_id: string; detail: string }[];
  return { ...f, db, ticket, assignment, doubt, accept, row, audits };
}

describe('accept_task 收下', () => {
  it.each(['done', 'end'])('做完（%s）没收的票：收下，记会话号和审计里主人那句原话', async (outcome) => {
    const r = rig(); r.ticket('t1', 'ended', outcome);
    const { turnId, out } = await r.accept('这个可以，收下吧', { ticket_id: 't1', asked: '收下吧' });
    expect(out).toMatchObject({ ok: true, ticket_id: 't1', doubt: false });
    expect(out.text).toContain('已验收');
    expect(r.row('t1')).toMatchObject({ accepted_session: `chat:${turnId}` });
    expect(r.row('t1').accepted_at).not.toBeNull();
    expect(r.audits()).toEqual([{ action: 'task.accept', actor_session: 'chat', target_id: 't1', detail: JSON.stringify({ via: 'chat', turn_id: turnId, asked: '收下吧' }) }]);
  });

  it('只有一张等验收的票：不带 ticket_id 也收', async () => {
    const r = rig(); r.ticket('t1', 'ended', 'done'); r.ticket('t2', 'ended', 'done', { accepted: true });
    expect((await r.accept('收下', { asked: '收下' })).out).toMatchObject({ ok: true, ticket_id: 't1' });
  });

  it('停在核实的票：按做完收下，完成卡收起，「做完了」记成已说过', async () => {
    const r = rig(); const a = r.doubt('t1');
    const { turnId, out } = await r.accept('我看过了没问题', { ticket_id: 't1', asked: '没问题' });
    expect(out).toMatchObject({ ok: true, doubt: true });
    expect(out.text).toContain('核实');
    expect(r.row('t1')).toMatchObject({ status: 'ended', outcome: 'done', accepted_session: `chat:${turnId}` });
    expect(r.db.prepare('SELECT status FROM inbox_items WHERE id=?').get(`completion:${a}`)).toEqual({ status: 'resolved' });
    const fact = r.db.prepare('SELECT category,reported_at FROM report_facts WHERE ticket_id=?').get('t1') as { category: string; reported_at: number | null };
    expect(fact.category).toBe('done');
    expect(fact.reported_at).not.toBeNull();
    expect(JSON.parse(r.audits()[0]?.detail ?? '{}')).toMatchObject({ completion_card: `completion:${a}` });
  });

  it('同一轮重放：仍算成功，不多记审计', async () => {
    const r = rig(); r.ticket('t1', 'ended', 'done');
    const first = await r.accept('收下', { ticket_id: 't1', asked: '收下' });
    const tool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger: r.ledger, writer: r.writer, workers: testWorkers({ codex: { adapter: 'codex-acp', executable: 'bundled' } }), dataDir: r.dataDir, deviceId: 'mac', turnId: first.turnId, threadId: 'thr-main', wake() {}, updated() {} }).find(t => t.name === 'accept_task'));
    expect(((await tool.execute('call', { ticket_id: 't1', asked: '收下' })).details as Outcome).ok).toBe(true);
    expect(r.audits()).toHaveLength(1);
  });
});

describe('accept_task 不收', () => {
  const reject = async (code: string, setup: (r: ReturnType<typeof rig>) => void, args: Record<string, unknown> = { ticket_id: 't1' }, said = '收下') => {
    const r = rig(); setup(r);
    const { out } = await r.accept(said, { asked: said, ...args });
    expect(out).toMatchObject({ ok: false, code });
    expect(r.audits()).toEqual([]);
    return { r, out };
  };

  it('asked 不是主人说过的话：asked_not_found，票不动', async () => {
    const { r } = await reject('asked_not_found', r => r.ticket('t1', 'ended', 'done'), { ticket_id: 't1', asked: '我编的一句话' });
    expect(r.row('t1').accepted_at).toBeNull();
  });
  it('asked 太短（1 个字）：asked_not_found', async () => { await reject('asked_not_found', r => r.ticket('t1', 'ended', 'done'), { ticket_id: 't1', asked: '好' }, '好'); });
  it('没有等验收的票：none_awaiting', async () => { await reject('none_awaiting', r => r.ticket('t1', 'ended', 'done', { accepted: true }), {}); });
  it('两张等验收的票又没指明：ambiguous，带上两张的号', async () => {
    const { out } = await reject('ambiguous', r => { r.ticket('t1', 'ended', 'done'); r.ticket('t2', 'ended', 'end'); }, {});
    expect(out.reason).toContain('t1'); expect(out.reason).toContain('t2');
  });
  it('号不对：not_found', async () => { await reject('not_found', () => {}, { ticket_id: 'nope' }); });
  it('已经验收过', async () => { await reject('already_accepted', r => r.ticket('t1', 'ended', 'done', { accepted: true })); });
  it('还在跑', async () => { await reject('running', r => r.ticket('t1', 'running')); });
  it('停着等别的事（审批、提问）：waiting', async () => { await reject('waiting', r => r.ticket('t1', 'waiting_user')); });
  it.each([['取消', (r: ReturnType<typeof rig>) => r.ticket('t1', 'ended', 'cancelled')], ['分支丢弃', (r: ReturnType<typeof rig>) => r.ticket('t1', 'ended', 'done', { discarded: true })]])('已放弃（%s）', async (_, setup) => { await reject('abandoned', setup); });
  it('失败了', async () => { await reject('failed', r => r.ticket('t1', 'ended', 'failed')); });
});

describe('GET /api/messages 的 report_tickets', () => {
  it('汇报消息只列报了「做完」的票，各带验收到哪', async () => {
    const r = rig();
    r.ticket('d1', 'ended', 'done'); r.ticket('d2', 'ended', 'done', { accepted: true }); r.ticket('p1', 'running'); r.ticket('f1', 'ended', 'failed');
    const facts: [string, string, string][] = [['d1', 'ended:done', 'done'], ['d2', 'ended:done', 'done'], ['p1', 'running', 'progress'], ['f1', 'ended:failed', 'failed']];
    const ids = facts.map(([t, state, cat], i) => {
      r.db.prepare('INSERT INTO report_facts (id,op_id,ticket_id,category,at) VALUES (?,?,?,?,1)').run(i + 1, `ticket:${t}:a:${state}`, t, cat);
      return i + 1;
    });
    const id = 'report:thr-main:1';
    r.db.prepare('INSERT INTO report_batches(op_id,inbound_id,thread_id,fact_ids,text) VALUES(?,?,?,?,?)').run(id, id, 'thr-main', JSON.stringify(ids), '汇报');
    r.db.prepare("INSERT INTO inbound(id,source,thread_id,body,created_at) VALUES(?,'report','thr-main','汇报',?)").run(id, new Date().toISOString());
    r.yuan.report(Date.now()); await r.yuan.settled();
    const app = createHttpApp({ dataDir: r.dataDir, config: r.config, ledger: r.ledger, writer: r.writer, yuan: r.yuan, hub: new StreamHub(), port: () => 8765 });
    const client = await boardClient(r.dataDir, 8765, (url, init) => app.request(url, init));
    const { messages } = await (await client('/api/messages')).json() as MessagesResponse;
    const msg = messages.find(m => m.type === 'assistant_message' && m.inbound_ids.includes(id));
    expect(msg?.type === 'assistant_message' && msg.report_tickets).toEqual([
      { id: 'd1', title: '任务d1', state: 'awaiting' },
      { id: 'd2', title: '任务d2', state: 'accepted' },
    ]);
  });
});


describe('已正常结束但停在 blocked 的任务', () => {
  const completed = (r: ReturnType<typeof rig>) => {
    r.ticket('t1', 'waiting_user'); const a = r.assignment('t1');
    r.db.prepare("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES(?,'stop',?,'x')")
      .run(a, JSON.stringify({ status: 'completed', reason: 'end_turn' }));
    return a;
  };
  const approval = (r: ReturnType<typeof rig>) => r.db.prepare("INSERT INTO approvals(id,ticket_id,action,detail,status) VALUES('pending','t1','worker_permission',?,'pending')")
    .run(JSON.stringify({ action: 'push', reason: '推送需要你批准' }));
  const question = (r: ReturnType<typeof rig>, status: string) => r.db.prepare('INSERT INTO delegations(id,op_id,ticket_id,assignment_id,question,status,created_at) VALUES(?,?,?,?,?,?,?)')
    .run('d1', 'question:as-t1', 't1', 'as-t1', '要选哪个？', status, 'x');
  const quota = (r: ReturnType<typeof rig>) => r.db.prepare("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES('as-t1','worker_quota',?,'x')")
    .run(JSON.stringify({ raw: '', reset_text: null, message: '额度用完，等恢复' }));

  it.each([true, false])('没有核实卡，明确收下（指名单号=%s）可按做完验收并收口旧卡和汇报', async explicit => {
    const r = rig(); const a = completed(r);
    r.ticket('other', 'running');
    r.db.prepare("UPDATE tickets SET origin_thread_id='thr-main' WHERE id='t1'").run();
    for (const id of ['t1', 'other']) r.db.prepare("INSERT INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES(?,'alert',?,?,'open','x')")
      .run(`alert:${id}`, id, JSON.stringify({ type: 'worker_finish_failed', title: '工人收尾出错' }));
    r.db.prepare("INSERT INTO report_facts(op_id,ticket_id,category,at) VALUES(?,'t1','blocked',1)").run(`ticket:t1:${a}:waiting_user:null`);
    const { out, turnId } = await r.accept('这个我收下了', { ...(explicit && { ticket_id: 't1' }), asked: '我收下了' });
    expect(out).toMatchObject({ ok: true, ticket_id: 't1', doubt: false });
    expect(r.row('t1')).toMatchObject({ status: 'ended', outcome: 'done', accepted_at: expect.any(String), accepted_session: `chat:${turnId}` });
    expect(r.audits()).toHaveLength(1);
    expect(r.db.prepare('SELECT id,status FROM inbox_items ORDER BY id').all()).toEqual([{ id: 'alert:other', status: 'open' }, { id: 'alert:t1', status: 'resolved' }]);
    expect(r.db.prepare("SELECT category FROM report_facts WHERE ticket_id='t1' AND category='done'").get()).toEqual({ category: 'done' });
    expect(r.db.prepare("SELECT 1 FROM report_facts WHERE ticket_id='t1' AND reported_at IS NULL").get()).toBeUndefined();
    stageReports(r.ledger, Date.now()); stageReports(r.ledger, Date.now() + 60_000);
    expect(r.db.prepare("SELECT 1 FROM inbound WHERE source='report'").get()).toBeUndefined();
  });

  it.each([
    ['待批审批', approval, '审批'],
    ['核实卡仍有待批审批', (r: ReturnType<typeof rig>) => {
      approval(r);
      r.db.prepare("INSERT INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES('completion:as-t1','alert','t1',?,'open','x')")
        .run(JSON.stringify({ type: 'completion_failed', assignment_id: 'as-t1' }));
    }, '审批'],
    ['正在代答无问题卡', (r: ReturnType<typeof rig>) => { question(r, 'pending'); }, '提问'],
    ['待答提问', (r: ReturnType<typeof rig>) => {
      question(r, 'escalated');
      r.db.prepare("INSERT INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES('question:d1','question','d1','{}','open','x')").run();
    }, '提问'],
    ['已答待继续的提问', (r: ReturnType<typeof rig>) => {
      question(r, 'answered');
      r.db.prepare("INSERT INTO steers(id,ticket_id,source,text,status,created_at,op_id) VALUES('s','t1','card','答复','recorded','x','delegate:d1')").run();
    }, '提问'],
    ['额度事件无卡', quota, '额度'],
    ['已选择等额度且卡已收起', (r: ReturnType<typeof rig>) => {
      quota(r);
      r.db.prepare("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES('as-t1','worker_quota_choice',?,'x')").run(JSON.stringify({ choice: 'wait' }));
      r.db.prepare("INSERT INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES('worker-quota:as-t1','alert','t1','{}','resolved','x')").run();
    }, '额度'],
    ['主人补充还没转给工人', (r: ReturnType<typeof rig>) => {
      r.db.prepare("INSERT INTO steers(id,ticket_id,source,text,status,assignment_id,created_at,op_id) VALUES('s2','t1','card','再把文档补一下','recorded','as-t1','x','steer-op')").run();
    }, '补充'],
    ['已批准的推送还在等元执行', (r: ReturnType<typeof rig>) => {
      r.db.prepare("INSERT INTO approvals(id,ticket_id,action,detail,status) VALUES('apr','t1','worker_permission',?,'approved')").run(JSON.stringify({ action: 'push', assignment_id: 'as-t1' }));
      r.db.prepare("INSERT INTO effects(id,op_id,kind,payload,status,created_at) VALUES('eff','approval-exec:apr','execute_approval','{}','pending','x')").run();
    }, '等元执行'],
  ] as const)('%s：依据账本拒绝，原因说明具体等待项', async (_name, setup, reason) => {
    const r = rig(); completed(r); setup(r);
    const { out } = await r.accept('收下这个任务', { ticket_id: 't1', asked: '收下这个任务' });
    expect(out).toMatchObject({ ok: false, code: 'waiting' });
    expect(out.reason).toContain(reason);
    expect(out.reason).not.toContain('审批、额度或提问');
    expect(r.row('t1')).toMatchObject({ status: 'waiting_user', accepted_at: null });
    expect(r.audits()).toEqual([]);
  });

  it('历史审批与已答问题、上一轮额度记录不阻止本轮结果收下', async () => {
    const r = rig(); completed(r); quota(r); question(r, 'escalated');
    r.db.prepare("INSERT INTO approvals(id,ticket_id,action,detail,status) VALUES('approved','t1','push','{}','approved')").run();
    r.db.prepare("INSERT INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES('question:d1','question','d1','{}','resolved','x')").run();
    r.db.prepare("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES('as-new','t1','s1','codex','mac','completed')").run();
    r.db.prepare("INSERT INTO worker_events(assignment_id,kind,payload,at) VALUES('as-new','stop',?,'x')").run(JSON.stringify({ status: 'completed', reason: 'end_turn' }));
    expect((await r.accept('这次收下', { ticket_id: 't1', asked: '这次收下' })).out.ok).toBe(true);
    expect(r.row('t1')).toMatchObject({ status: 'ended', outcome: 'done' });
  });

  it('批准的动作已执行完或执行失败、补充已转交或作废：不再挡收下', async () => {
    const r = rig(); completed(r);
    const approved = r.db.prepare("INSERT INTO approvals(id,ticket_id,action,detail,status,executed_at,exec_result) VALUES(?,'t1','worker_permission',?,'approved',?,?)");
    approved.run('ok', JSON.stringify({ action: 'push' }), 'x', JSON.stringify({ ok: true, text: '已推送' }));
    approved.run('bad', JSON.stringify({ action: 'push' }), null, JSON.stringify({ ok: false, reason: '远端拒绝' }));
    const effect = r.db.prepare("INSERT INTO effects(id,op_id,kind,payload,status,created_at) VALUES(?,?,'execute_approval','{}',?,'x')");
    effect.run('e1', 'approval-exec:ok', 'done'); effect.run('e2', 'approval-exec:bad', 'done');
    const steer = r.db.prepare("INSERT INTO steers(id,ticket_id,source,text,status,assignment_id,created_at,op_id) VALUES(?,'t1','card','补充',?,'as-t1','x',?)");
    steer.run('s-adopted', 'adopted', 'op-a'); steer.run('s-failed', 'failed', 'op-f');
    expect((await r.accept('收下吧', { ticket_id: 't1', asked: '收下吧' })).out.ok).toBe(true);
  });

  it.each(['missing', 'failed', 'cancelled', 'new_assignment'])('%s 不能把旧工人结束当成正常做完', async kind => {
    const r = rig(); completed(r);
    if (kind === 'missing') r.db.prepare('DELETE FROM worker_events').run();
    else if (kind === 'new_assignment') r.db.prepare("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES('as-new','t1','s1','codex','mac','running')").run();
    else r.db.prepare("UPDATE worker_events SET payload=? WHERE kind='stop'").run(JSON.stringify({ status: kind === 'failed' ? 'failed' : 'stopped', reason: kind }));
    const { out } = await r.accept('收下这个任务', { ticket_id: 't1', asked: '收下这个任务' });
    expect(out).toMatchObject({ ok: false, code: 'waiting' });
    expect(out.reason).not.toContain('审批、额度或提问');
    expect(r.row('t1').accepted_at).toBeNull();
  });
});
