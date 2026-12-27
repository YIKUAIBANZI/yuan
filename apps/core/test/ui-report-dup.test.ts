// 第 13 条（界面线 11-08 发现，questions 224）：同一线程里相邻两条汇报原文一模一样，元会连说两遍。
// core 修法：同一线程同一原文 5 分钟内只发一次；只有进展/开工类事实时原文没变就不重发。
import { expect, it } from 'vitest';
import { fixture } from './m3-fixture.ts';
import { REPORT_DEDUP_MS, REPORT_INTERVAL_MS, duplicateReport, stageReports } from '../src/ledger/reports.ts';

const reportTexts = (f: ReturnType<typeof fixture>) => (f.ledger.db.prepare("SELECT body FROM inbound WHERE source='report' ORDER BY rowid").all() as { body: string }[]).map(row => row.body);

// 现象：启动核验（milestone）先报一句；15 分钟后普通进展再报，任务状态没变，原文逐字相同。
it('同一线程相邻两条汇报原文相同不应再发第二条（启动核验后 15 分钟进展汇报）', () => {
  const f = fixture();
  const assignment = f.latest().id;
  f.tickets.event(assignment, 'init_verified', { model: 'fake-default' });
  const start = Date.now();
  stageReports(f.ledger, start);
  f.tickets.event(assignment, 'tool_call', { title: 'Read README.md' });
  stageReports(f.ledger, start + REPORT_INTERVAL_MS + 1000);
  const texts = reportTexts(f);
  expect(texts.length).toBeGreaterThan(0);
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

it('duplicateReport 边界：原文不同、没有上一条、其间又开过工都要发；同一张票同一句话 5 分钟内不再单独发', () => {
  const now = 1_000_000;
  const stuck = '1 个任务：A 卡住了。';
  expect(duplicateReport(undefined, stuck, [{ category: 'blocked', line: 'A 卡住了' }], now)).toBe(false);
  expect(duplicateReport({ text: stuck, at: now - 1000 }, '1 个任务：A 在执行。', [{ category: 'progress', line: 'A 在执行' }], now)).toBe(false);
  expect(duplicateReport({ text: stuck, at: now - 1000 }, stuck, [{ category: 'blocked', line: 'A 卡住了' }], now)).toBe(true);
  expect(duplicateReport({ text: stuck, at: now - REPORT_DEDUP_MS }, stuck, [{ category: 'needs_approval', line: 'A 卡住了' }], now)).toBe(false);
  expect(duplicateReport({ text: stuck, at: now - REPORT_DEDUP_MS * 10 }, stuck, [{ category: 'progress', line: 'A 卡住了' }, { category: 'milestone', line: 'A 卡住了' }], now)).toBe(true);
  // 其间又开过工（line 为 null）：同一句话也是新消息。
  expect(duplicateReport({ text: stuck, at: now - 1000 }, stuck, [{ category: 'blocked', line: null }], now)).toBe(false);
  // 全文变了（别的票已结束不再列出），这张票的那句没变：不发；只是前缀相同不算。
  expect(duplicateReport({ text: '2 个任务：B 完成了，A 卡住了。', at: now - 1000 }, stuck, [{ category: 'blocked', line: 'A 卡住了' }], now)).toBe(true);
  expect(duplicateReport({ text: '1 个任务：A 卡住了；元替你答了 1 个问题，可在工人卡查看和推翻。', at: now - 1000 }, stuck, [{ category: 'blocked', line: 'A 卡住了' }], now)).toBe(false);
});
