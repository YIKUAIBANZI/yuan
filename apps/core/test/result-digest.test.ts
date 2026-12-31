import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ArchiveEvent } from '@yuan/shared';
import { Ledger } from '../src/ledger/db.ts';
import { DIGEST_TOKENS, resultDigest, taskWorkerResult } from '../src/ledger/worker-results.ts';
import { assemble, contextText, type ContextTask, type ViewInput } from '../src/agent/view.ts';
import { estimateTokens } from '../src/memory/inject.ts';

const claim = (text: string) => ({ text: text.slice(-16000), note: '工人自述，未核实' });
const repoReport = (over: Record<string, unknown> = {}) => ({
  report_managed: true, ticket_id: 'tkt-a', assignment_id: 'asg-1', status: 'completed', outcome: null, verdict: 'pass',
  verification: [{ criterion: 'new_commit', status: 'pass' }, { criterion: 'tests', status: 'pass' }],
  diff_stat: ' src/a.ts | 3 ++-\n src/b.ts | 10 +++++-----\n 2 files changed, 8 insertions(+), 5 deletions(-)', denied_actions: [], pending_approvals: [],
  tests_not_run: '', test_output_tail: 'TEST-OUTPUT-LINE', worker_claim: claim('做了A。'), ...over });

it('工人最后一条消息 2 万字：摘要不超过上限，头尾都在、中间略去；get_task 仍是 16000 字的全文', () => {
  const said = `开头标记${'中'.repeat(10000)}结尾标记${'文'.repeat(9980)}END`;
  const body = JSON.stringify(repoReport({ worker_claim: claim(said) }));
  const digest = resultDigest(body);
  expect(estimateTokens(digest)).toBeLessThanOrEqual(DIGEST_TOKENS);
  expect(digest).toContain('工人说（未核实）：'); expect(digest).toContain('…略…'); expect(digest).toContain('END');
  const events = [{ event_id: 'e1', type: 'task_event', text: body, ticket_id: 'tkt-a' }] as unknown as ArchiveEvent[];
  expect(estimateTokens(contextText(events[0] as ArchiveEvent))).toBeLessThanOrEqual(DIGEST_TOKENS + 20);

  const ledger = new Ledger(mkdtempSync(join(tmpdir(), 'yuan-digest-')));
  ledger.db.prepare("INSERT INTO inbound(id,source,ticket_id,body,created_at) VALUES('i1','worker','tkt-a',?,'2026-01-01')").run(body);
  const full = (taskWorkerResult(ledger, 'tkt-a').worker_claim as { text: string }).text;
  expect(full).toHaveLength(16000); expect(full.endsWith('END')).toBe(true);
  ledger.close();
});

it('工人标了没验的：交代很长从中间截短时，前台那一轮照样看得到', () => {
  const said = `改好了\n${'前'.repeat(4000)}\n- [ ] 支付按钮没测，要账号\n${'后'.repeat(4000)}`;
  const digest = resultDigest(JSON.stringify(repoReport({ worker_claim: claim(said) })));
  expect(estimateTokens(digest)).toBeLessThanOrEqual(DIGEST_TOKENS);
  expect(digest).toContain('…略…');
  expect(digest).toContain('支付按钮没测，要账号');
});

it('工人说得不长时原样保留', () => {
  expect(resultDigest(JSON.stringify(repoReport()))).toContain('工人说（未核实）：\n做了A。');
});

it('核验通过：没有测试输出；没过：只有最后 40 行', () => {
  expect(resultDigest(JSON.stringify(repoReport()))).not.toContain('TEST-OUTPUT-LINE');
  const tail = Array.from({ length: 60 }, (_, i) => `line-${i + 1}`).join('\n');
  const failed = resultDigest(JSON.stringify(repoReport({ verdict: 'fail', verification: [{ criterion: 'tests', status: 'fail', reason: '2 个用例红' }], test_output_tail: tail })));
  expect(failed).toContain('tests没过（2 个用例红）'); expect(failed).toContain('line-60'); expect(failed).toContain('line-21');
  expect(failed).not.toContain('line-20\n'); expect(failed).not.toMatch(/line-1\n/);
});

it('回报里写的是在执行，账本里已停掉：摘要是停掉', () => {
  const body = JSON.stringify(repoReport({ status: 'running', outcome: null }));
  expect(resultDigest(body)).toContain('任务 tkt-a：进行中');
  expect(resultDigest(body, { status: 'ended', outcome: 'cancelled' })).toContain('任务 tkt-a：已确认停止');
});

it('没仓库的任务：列明确标出的交付物文件名', () => {
  const body = JSON.stringify({ report_managed: true, ticket_id: 'tkt-p', deliverables: ['/x/报告.md', '/x/数据.csv'], status: 'completed', outcome: 'done', artifacts: [{ path: '/x/报告.md', name: '报告.md', size: 1 }, { path: '/x/数据.csv', name: '数据.csv', size: 2 }], denied_actions: [], pending_approvals: [], verification: [], worker_claim: claim('整理好了') });
  expect(resultDigest(body)).toContain('产物：报告.md、数据.csv');
});

it('旧回报里的 last_message 也按工人自述收进摘要', () => {
  expect(resultDigest(JSON.stringify({ ticket_id: 'tkt-o', last_message: '旧的说法' }))).toContain('工人说（未核实）：\n旧的说法');
});

const at = (m: number) => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString();
const ev = (n: number, type: ArchiveEvent['type'], text: string, extra: object = {}) => ({ event_id: `evt-${n}`, device_id: 'mac', device_seq: n, thread_id: 'thr-main', parent_event_id: null, occurred_at: at(n), recorded_at: at(n), text, type, actor: type === 'user_message' ? 'banz' : 'worker', ...extra }) as ArchiveEvent;
const ended: ContextTask = { id: 'tkt-a', title: '改按钮', status: 'ended', outcome: 'done', created_at: at(0), updated_at: at(0), has_live_assignment: 0 };
const view = (events: ArchiveEvent[], pendingIds: string[]): ViewInput => ({ stable: '我是元', memory: { index: '', profile: '', preferences: '', taste: '' }, summary: null, events, pendingIds, tasks: [ended], scene: '', waits: null, now: 0 });

it('票结束后主人追问改了哪些文件：历史里就有改动汇总，不用 get_task', () => {
  const events = [ev(1, 'user_message', '改一下'), ev(2, 'assistant_message', '派了', { turn_id: 't2', inbound_ids: ['evt-1'] }),
    ev(3, 'task_event', JSON.stringify(repoReport({ outcome: 'done' })), { ticket_id: 'tkt-a' }),
    ev(4, 'assistant_message', '改好了', { turn_id: 't4', inbound_ids: ['evt-3'] }), ev(5, 'user_message', '它改了哪些文件')];
  const v = assemble(view(events, ['evt-5']));
  const text = v.history.map(e => e.text).join('\n');
  expect(text).toContain('2 files changed'); expect(text).toContain('src/a.ts、src/b.ts');
});

it('已结束的票有三条任务事件：历史里只出现一次，在最后一条的位置', () => {
  const events = [ev(1, 'user_message', '改一下'), ev(2, 'assistant_message', '派了', { turn_id: 't2', inbound_ids: ['evt-1'] }),
    ev(3, 'task_event', JSON.stringify(repoReport({ status: 'running' })), { ticket_id: 'tkt-a' }),
    ev(4, 'task_event', JSON.stringify(repoReport({ status: 'running' })), { ticket_id: 'tkt-a' }),
    ev(5, 'task_event', JSON.stringify(repoReport()), { ticket_id: 'tkt-a' }),
    ev(6, 'assistant_message', '好了', { turn_id: 't6', inbound_ids: ['evt-3', 'evt-4', 'evt-5'] }), ev(7, 'user_message', '谢谢')];
  const v = assemble(view(events, ['evt-7']));
  expect(v.history.filter(e => e.type === 'task_event').map(e => e.event_id)).toEqual(['evt-5']);
});

it('没仓库的票（回报里有 task_dir）做完只算「已交付，内容没核实」，带仓库的才是「已完成」', () => {
  const plain = JSON.stringify(repoReport({ task_dir: '/d/tasks/a', diff_stat: undefined }));
  expect(resultDigest(plain, { status: 'ended', outcome: 'done' })).toContain('已交付，内容没核实');
  expect(resultDigest(plain, { status: 'ended', outcome: 'done' })).not.toContain('已完成');
  expect(resultDigest(JSON.stringify(repoReport()), { status: 'ended', outcome: 'done' })).toContain('已完成');
});

it('主人批准后 core 已执行的动作列在摘要里，排在工人自述前面；没有就没这一行', () => {
  const claimed = claim('点击返回待审批，不知道发没发');
  const digest = resultDigest(JSON.stringify(repoReport({ executed_actions: ['browser.browser_click'], worker_claim: claimed })));
  expect(digest).toContain('你批准后 core 已执行：browser.browser_click');
  expect(digest.indexOf('你批准后 core 已执行')).toBeLessThan(digest.indexOf('工人说（未核实）'));
  expect(resultDigest(JSON.stringify(repoReport({ worker_claim: claimed })))).not.toContain('已执行');
  expect(resultDigest(JSON.stringify(repoReport({ executed_actions: [], worker_claim: claimed })))).not.toContain('已执行');
});

it('交活摘要：不把几百个源码和素材文件名交给前台转述，未标记只列文档', () => {
  const artifacts = [{ path: '/x/调研.md', name: '调研.md' }, ...Array.from({ length: 250 }, (_, n) => ({ path: `/x/source/${n}.ts`, name: `${n}.ts` }))];
  const digest = resultDigest(JSON.stringify({ ticket_id: 't', artifacts, worker_claim: claim('结论已写好') }));
  expect(digest).toContain('产物：调研.md'); expect(digest).toContain('其余 250 个文件在对应任务详情查看');
  expect(digest).not.toContain('0.ts'); expect(digest).toContain('结论已写好');
});
