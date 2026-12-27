// 界面线第 223/226 条：提问和受阻要分开说。core 在任务状态（waiting_on + wording）和汇报原文里区分"工人在问你"和"卡住了"。
import { afterEach, expect, it } from 'vitest';
import { fixture } from './m3-fixture.ts';
import { present, testConfig } from './helpers.ts';
import { startInProcessFakeLLM } from './fakes/in-process-llm.ts';
import { snapshotRefs } from '../src/workers/refs-snapshot.ts';
import { git } from '../src/workers/worktree.ts';
import { recordReport, stageReports } from '../src/ledger/reports.ts';
import { listInbox } from '../src/ledger/inbox.ts';

const fakes: ReturnType<typeof startInProcessFakeLLM>[] = [];
afterEach(async () => { for (const fake of fakes.splice(0).reverse()) await fake.close(); });
function setup() {
  const fake = startInProcessFakeLLM(); fakes.push(fake);
  const f = fixture();
  f.config.providers = testConfig(f.d, fake.baseUrl).providers;
  f.config.models.router = { provider: 'local', model: 'deepseek-flash', thinking: 'off' };
  return f;
}
type F = ReturnType<typeof fixture>;
const reports = (f: F) => (f.ledger.db.prepare("SELECT body FROM inbound WHERE source='report' ORDER BY rowid").all() as { body: string }[]).map(r => r.body);

it('工人在问：任务状态是 question、写"工人在问你问题"，汇报也这么说，不说卡住了', async () => {
  const f = setup();
  const a = f.latest();
  f.ledger.db.prepare('UPDATE sessions SET cwd=?,branch=?,baseline=?,external_id=? WHERE id=?').run(f.repo, git(f.repo, ['branch', '--show-current']), git(f.repo, ['rev-parse', 'HEAD']), 'fake-session', a.session_id);
  f.tickets.event(a.id, 'refs_snapshot', snapshotRefs(f.repo));
  f.ledger.db.prepare("UPDATE assignments SET status='completed' WHERE id=?").run(a.id);
  f.ledger.db.prepare("UPDATE tickets SET status='running' WHERE id=?").run(f.ticket.id);
  // 代答模型判上报，问题转给 Banz。
  present(fakes.at(-1)).plan.push({ text: JSON.stringify({ decision: 'escalate', answer: '要 Banz 定用哪个方案', basis: '两个方案交付不同' }) });
  f.runner.report(a.id, 'fake result', '已完成部分已提交\nYUAN_QUESTION: Banz 说过用方案一，对吗？');
  await f.execute('delegate_question');
  expect(listInbox(f.ledger).some(i => i.kind === 'question')).toBe(true);
  const view = present(f.tickets.view(f.ticket.id));
  expect(view.waiting_on).toBe('question');
  expect(view.wording.confirmed).toBe('工人在问你问题，等你回答');
  stageReports(f.ledger, Date.now());
  const text = present(reports(f).at(-1));
  expect(text).toContain('工人在问你问题，等你回答');
  expect(text).not.toContain('卡住了');
});

it('卡住了：没有提问卡的等待是 blocked、写"卡住了"，汇报也这么说，不说在问你', () => {
  const f = setup();
  f.ledger.db.prepare("UPDATE tickets SET status='waiting_user' WHERE id=?").run(f.ticket.id);
  f.ledger.db.prepare("UPDATE assignments SET status='completed' WHERE id=?").run(f.latest().id);
  recordReport(f.ledger, 'blocked:verify', f.ticket.id, 'blocked');
  const view = present(f.tickets.view(f.ticket.id));
  expect(view.waiting_on).toBe('blocked');
  expect(view.wording.confirmed).toBe('卡住了，等你处理');
  stageReports(f.ledger, Date.now());
  const text = present(reports(f).at(-1));
  expect(text).toContain('卡住了：核实或运行受阻，等你处理');
  expect(text).not.toContain('在问你');
});

it('不在等待的任务不带 waiting_on', () => {
  const f = setup();
  expect(present(f.tickets.view(f.ticket.id)).waiting_on).toBeUndefined();
});
