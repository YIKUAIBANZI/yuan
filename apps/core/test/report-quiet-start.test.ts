// 第一次真跑：一次派三件事，13 分钟十来条摘要，开头三条只是「又一张开工了」，后面两条是同一张票的「卡住了」重报。
// 开工不单独惊动主人，搭着下一条值得说的摘要一起算已汇报；同一张票上一条刚说过同一句、其间没再开工，就不再单独发。
import { expect, it } from 'vitest';
import type { ReportFact, ReportTask } from '@yuan/shared';
import { fixture } from './m3-fixture.ts';
import { planReport, recordReport, stageReports } from '../src/ledger/reports.ts';

type F = ReturnType<typeof fixture>;
const texts = (f: F) => (f.ledger.db.prepare("SELECT body FROM inbound WHERE source='report' ORDER BY rowid").all() as { body: string }[]).map(r => r.body);
const pending = (f: F) => f.ledger.db.prepare('SELECT count(*) AS n FROM report_facts WHERE reported_at IS NULL').get() as { n: number };
const STUCK = '卡住了：核实或运行受阻，等你处理';

function three() {
  const f = fixture();
  f.ledger.db.prepare("UPDATE tickets SET title='周报' WHERE id=?").run(f.ticket.id);
  const more = ['webauth', 'chatlog'].map(title => f.tickets.dispatch(`dispatch:${title}`, { title, goal: 'goal', repo: f.repo, worker: 'fake', threadId: 'thr-main', nodeId: 'mac', completion: [] }));
  const [weekly, webauth, chatlog] = [f.ticket.id, ...more.map(t => t.id)] as [string, string, string];
  const set = (id: string, status: string, at: number, outcome: string | null = null) =>
    f.ledger.db.prepare('UPDATE tickets SET status=?,outcome=?,updated_at=? WHERE id=?').run(status, outcome, new Date(at).toISOString(), id);
  // 工人 init_verified 落成的开工事实。
  const start = (id: string, at: number) => { set(id, 'running', at); recordReport(f.ledger, `event:start:${id}:${at}`, id, 'milestone', at); stageReports(f.ledger, at); };
  return { f, weekly, webauth, chatlog, set, start };
}

it('三张票先后开工、别的什么都没发生：一条摘要都不发', () => {
  const { f, weekly, webauth, chatlog, start } = three();
  const t0 = Date.now();
  start(weekly, t0); start(webauth, t0 + 4000); start(chatlog, t0 + 8000);
  stageReports(f.ledger, t0 + 60_000);
  expect(texts(f)).toEqual([]);
});

it('其中一张做完：发一条，三张票现状都在；攒下的开工随这条算已汇报，之后不补发', () => {
  const { f, weekly, webauth, chatlog, set, start } = three();
  const t0 = Date.now();
  start(weekly, t0); start(webauth, t0 + 4000); start(chatlog, t0 + 8000);
  set(weekly, 'ended', t0 + 60_000, 'done');
  stageReports(f.ledger, t0 + 60_000);
  expect(texts(f)).toEqual(['3 个任务：周报 完成了，webauth 在执行，chatlog 在执行。']);
  expect(pending(f)).toEqual({ n: 0 });
  stageReports(f.ledger, t0 + 120_000);
  stageReports(f.ledger, t0 + 3_600_000);
  expect(texts(f)).toHaveLength(1);
});

it('一张票卡住等主人：立刻发，不受开工规则影响', () => {
  const { f, weekly, webauth, chatlog, set, start } = three();
  const t0 = Date.now();
  start(weekly, t0); start(webauth, t0 + 4000); start(chatlog, t0 + 8000);
  set(chatlog, 'waiting_user', t0 + 30_000);
  stageReports(f.ledger, t0 + 30_000);
  expect(texts(f)).toEqual([`3 个任务：周报 在执行，webauth 在执行，chatlog ${STUCK}。`]);
  expect(pending(f)).toEqual({ n: 0 });
});

it('真跑的事实序列：3 张依次开工，两张卡住，一张做完，两张卡住换了工人重记一遍 → 3 条', () => {
  const { f, weekly, webauth, chatlog, set, start } = three();
  const t0 = Date.now();
  start(weekly, t0); start(webauth, t0 + 4000); start(chatlog, t0 + 9000);
  set(chatlog, 'waiting_user', t0 + 41_000); stageReports(f.ledger, t0 + 41_000);
  set(webauth, 'waiting_user', t0 + 47_000); stageReports(f.ledger, t0 + 47_000);
  // 周报的工人问了个问题，元代答后换新工人续跑：开工一次，然后做完。
  start(weekly, t0 + 52_000);
  set(weekly, 'ended', t0 + 59_000, 'done'); stageReports(f.ledger, t0 + 59_000);
  // 两张卡住的票换了新 assignment，状态没变，账本又各记了一条卡住（现场 762/763）。
  recordReport(f.ledger, `ticket:${chatlog}:asg-2:waiting_user:null`, chatlog, 'blocked', t0 + 41_000); stageReports(f.ledger, t0 + 162_000);
  recordReport(f.ledger, `ticket:${webauth}:asg-2:waiting_user:null`, webauth, 'blocked', t0 + 47_000); stageReports(f.ledger, t0 + 165_000);
  expect(texts(f)).toEqual([
    `3 个任务：周报 在执行，webauth 在执行，chatlog ${STUCK}。`,
    `3 个任务：周报 在执行，webauth ${STUCK}，chatlog ${STUCK}。`,
    `3 个任务：周报 完成了，webauth ${STUCK}，chatlog ${STUCK}。`,
  ]);
  expect(pending(f)).toEqual({ n: 0 });
});

it('卡住→重新开工→又卡住：5 分钟内同一句话也要再说，因为其间开过工', () => {
  const { f, weekly, set, start } = three();
  const t0 = Date.now();
  start(weekly, t0);
  set(weekly, 'waiting_user', t0 + 10_000); stageReports(f.ledger, t0 + 10_000);
  start(weekly, t0 + 30_000);
  set(weekly, 'waiting_user', t0 + 60_000);
  recordReport(f.ledger, `ticket:${weekly}:asg-2:waiting_user:null`, weekly, 'blocked', t0 + 60_000); stageReports(f.ledger, t0 + 60_000);
  expect(texts(f)).toHaveLength(2);
  expect(texts(f)[1]).toBe(texts(f)[0]);
});

it('「元替你答了 N 个问题」由续跑的开工带出，不单独发；搭下一条一起说', () => {
  const task: ReportTask = { id: 'a', title: '周报', status: 'running', outcome: null, report_mode: 'phase', delegation_count: 1 };
  const start: ReportFact = { id: 1, ticket_id: 'a', category: 'milestone', at: 0 };
  expect(planReport([task], [start], 0, 1)).toBeNull();
  const done = { ...task, status: 'ended' as const, outcome: 'done' as const };
  expect(planReport([done], [start, { id: 2, ticket_id: 'a', category: 'done', at: 1 }], 0, 1)).toMatchObject({ ids: [1, 2], text: '1 个任务：周报 完成了；元替你答了 1 个问题，可在工人卡查看和推翻。' });
});
