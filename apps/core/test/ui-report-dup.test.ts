// 第 13 条（界面线 11-08 发现，questions 224）：同一线程里相邻两条汇报原文一模一样，元会连说两遍。
// core 修法：每张票和上一次说到它的那条比，同一句话 5 分钟内只发一次。
import { expect, it } from 'vitest';
import { fixture } from './m3-fixture.ts';
import { planned } from './plan-step.ts';
import { REPORT_DEDUP_MS, REPORT_INTERVAL_MS, duplicateReport, recordReport, stageReports } from '../src/ledger/reports.ts';

const reportTexts = (f: ReturnType<typeof fixture>) => (f.ledger.db.prepare("SELECT body FROM inbound WHERE source='report' ORDER BY rowid").all() as { body: string }[]).map(row => row.body);

// 现象：启动核验（milestone）先报一句；15 分钟后普通进展再报，任务状态没变，原文逐字相同。
it('同一线程相邻两条汇报原文相同不应再发第二条（启动核验后 15 分钟进展汇报）', () => {
  const f = fixture();
  const assignment = f.latest().id;
  f.ledger.db.prepare("UPDATE tickets SET status='running' WHERE id=?").run(f.ticket.id);
  f.tickets.event(assignment, 'init_verified', { model: 'fake-default' });
  const start = Date.now();
  stageReports(f.ledger, start);
  planned(f, f.ticket.id, ['读代码'], { at: start + 1000, next: '改代码' });
  stageReports(f.ledger, start + REPORT_INTERVAL_MS + 1000);
  // 又过一个间隔：工人还在动、清单重交了一遍，没做完新的。
  f.tickets.event(assignment, 'tool_call', { title: 'Read README.md' });
  planned(f, f.ticket.id, ['读代码'], { at: start + REPORT_INTERVAL_MS + 2000, next: '改代码' });
  stageReports(f.ledger, start + 2 * REPORT_INTERVAL_MS + 2000);
  const texts = reportTexts(f);
  expect(texts).toHaveLength(1);
  expect(texts.filter((text, index) => text === texts[index - 1])).toEqual([]);
  // 被吞掉的事实也已收口，下一轮不会再拿出来。
  expect(f.ledger.db.prepare('SELECT count(*) AS n FROM report_facts WHERE reported_at IS NULL').get()).toEqual({ n: 0 });
});

it('卡住类汇报同一原文 5 分钟内只发一次，过了 5 分钟再提醒', () => {
  const f = fixture();
  const assignment = f.latest().id;
  const ticket = f.latest().ticket_id;
  const start = Date.now();
  f.tickets.event(assignment, 'unknown', {});
  stageReports(f.ledger, start);
  expect(reportTexts(f)).toHaveLength(1);
  // 同一张票 2 分钟后又一条卡住事实，原文不变：不发。
  f.ledger.db.prepare("INSERT INTO report_facts(op_id,ticket_id,category,at) VALUES('t-dup-1',?,'blocked',?)").run(ticket, start + 120_000);
  stageReports(f.ledger, start + 120_000);
  expect(reportTexts(f)).toHaveLength(1);
  // 超过 5 分钟后同样的卡住事实：再提醒一次。
  f.ledger.db.prepare("INSERT INTO report_facts(op_id,ticket_id,category,at) VALUES('t-dup-2',?,'blocked',?)").run(ticket, start + REPORT_DEDUP_MS + 1000);
  stageReports(f.ledger, start + REPORT_DEDUP_MS + 1000);
  const texts = reportTexts(f);
  expect(texts).toHaveLength(2);
  expect(texts[1]).toBe(texts[0]);
});

it('duplicateReport 边界：原文不同、没有上一条、其间又开过工、过了 5 分钟都要发；同一张票同一句话 5 分钟内不再单独发', () => {
  const now = 1_000_000;
  const said = (text: string, ago = 1000) => ({ text, at: now - ago });
  const stuck = '1 个任务：A 卡住了。';
  const one = (line: string | null, last?: { text: string; at: number }) => duplicateReport([{ line, ...(last && { last }) }], now);
  expect(one('A 卡住了')).toBe(false);
  expect(one('A 在执行', said(stuck))).toBe(false);
  expect(one('A 卡住了', said(stuck))).toBe(true);
  expect(one('A 卡住了', said(stuck, REPORT_DEDUP_MS))).toBe(false);
  // 其间又开过工（line 为 null）：同一句话也是新消息。
  expect(one(null, said(stuck))).toBe(false);
  // 上一条还带着别的票，这张票的那句没变：不发；只是前缀相同不算。
  expect(one('A 卡住了', said('2 个任务：B 完成了，A 卡住了。'))).toBe(true);
  expect(one('A 卡住了', said('1 个任务：A 卡住了；元替你答了 1 个问题，可在工人卡查看和推翻。'))).toBe(false);
  // 以问号收尾的那句，原文没有句号。
  expect(one('A 在问：用哪个？', said('1 个任务：A 在问：用哪个？'))).toBe(true);
  // 几张票各比各的上一条；有一张是新消息就要发。
  const a = { line: 'A 卡住了', last: said(stuck) }; const b = { line: 'B 卡住了', last: said('1 个任务：B 卡住了。') };
  expect(duplicateReport([a, b], now)).toBe(true);
  expect(duplicateReport([a, { line: 'B 卡住了' }], now)).toBe(false);
});

const stick = (f: ReturnType<typeof fixture>, ticketId: string, op: string, at: number) => {
  f.ledger.db.prepare("UPDATE tickets SET status='waiting_user' WHERE id=?").run(ticketId);
  recordReport(f.ledger, op, ticketId, 'blocked', at);
  stageReports(f.ledger, at);
};

it('两张票交替汇报：各自的同一句 5 分钟内不重发，过了再提醒', () => {
  const f = fixture(); const start = Date.now();
  const other = f.tickets.dispatch('dispatch:other', { title: 'other', goal: 'g', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] }).id;
  stick(f, f.ticket.id, 'a-1', start);
  stick(f, other, 'b-1', start + 1000);
  stick(f, f.ticket.id, 'a-2', start + 2000);
  stick(f, other, 'b-2', start + 3000);
  expect(reportTexts(f)).toEqual([expect.stringContaining('task 卡住了'), expect.stringContaining('other 卡住了')]);
  stick(f, f.ticket.id, 'a-3', start + REPORT_DEDUP_MS + 4000);
  expect(reportTexts(f)).toHaveLength(3);
});

it('以「？」收尾的同一个问题 5 分钟内不重发', () => {
  const f = fixture(); const start = Date.now(); const db = f.ledger.db;
  db.prepare("INSERT INTO delegations(id,op_id,ticket_id,assignment_id,question,status,created_at) VALUES('q1','question:q1',?,?,'端口用哪个？','escalated','x')").run(f.ticket.id, f.latest().id);
  db.prepare("INSERT INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES('inbox-q1','question','q1','{}','open','x')").run();
  stick(f, f.ticket.id, 'ask-1', start);
  stick(f, f.ticket.id, 'ask-2', start + 60_000);
  expect(reportTexts(f)).toEqual([expect.stringMatching(/端口用哪个？$/)]);
});
