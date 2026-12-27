// Banz 11-08 c/b：折叠行和汇报句同一个生成器；括号解释只进依据；待你处理卡一句谁要做什么。
import { expect, it } from 'vitest';
import type { InboxItem, TaskView } from '@yuan/shared';
import { conclusionOf, conclusionText, reportSentence, splitReport } from '../src/conclusion.ts';
import { inboxSentence } from '@yuan/shared';
import { stepEntries } from '../src/task-state.ts';
import { latestLine } from '../src/ui-state.ts';

const task = (over: Partial<TaskView> = {}): TaskView => ({ id: 't', rev: 1, report_mode: 'phase', title: '推送发布', assignment_ids: ['a'], worker: 'fake', branch: 'yuan/t', baseline: null, status: 'running', ticket_status: 'running', outcome: null, accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], wording: { recorded: '', delivered: null, confirmed: null }, events: [], ...over });
const approval = (action: string, command?: string): InboxItem => ({ id: `i-${action}`, kind: 'approval', ref_id: 'a', body: {}, status: 'open', created_at: '',
  context: { task_title: '推送发布', worker: 'fake', worktree: null, branch: 'yuan/t' },
  approval: { id: 'a', ticket_id: 't', action: 'worker_permission', status: 'pending', decided_at: null, detail: { action, ...(command && { request: { toolCall: { rawInput: { command } } } }) } } } as InboxItem);

it.each([
  ['1 个任务：推送发布 等你处理 push（M3 只能拒绝）。', task({ status: 'completed', ticket_status: 'waiting_user' }), [approval('push')], '1 个任务：推送发布 待批准推送代码。', ['推送发布：推送代码：M3 只能拒绝']],
  ['1 个任务：推送发布 卡在 push（工人已尝试，被拒），等你处理。', task({ status: 'completed', ticket_status: 'waiting_user' }), [approval('push')], '1 个任务：推送发布 待批准推送代码。', ['推送发布：推送代码：工人已尝试，被拒']],
  ['1 个任务：推送发布 已结束，未核实为 done。', task({ status: 'completed', ticket_status: 'ended', outcome: 'end' as TaskView['outcome'] }), [], '1 个任务：推送发布 已交付。', []],
  ['1 个任务：推送发布 完成了；没跑测试（仓库没配置测试命令）。', task({ status: 'completed', ticket_status: 'ended', outcome: 'done' }), [], '1 个任务：推送发布 已交付。', ['推送发布：没跑测试（仓库没配置测试命令）']],
  ['1 个任务：推送发布 在执行。', task(), [], '1 个任务：推送发布 执行中。', []],
  // B 截图走查：工人还在跑（工单不是等你处理）时 core 已报"等你处理 push"，折叠行不能还写"在执行"。
  ['1 个任务：推送发布 等你处理 push（M3 只能拒绝）。', task(), [approval('push')], '1 个任务：推送发布 待批准推送代码。', ['推送发布：推送代码：M3 只能拒绝']],
  ['1 个任务：推送发布 的 push 被拒，工人还在执行。', task(), [], '1 个任务：推送发布 执行中。', ['推送发布：push 被拒']],
  // Mac 截图走查：工人提问时 core 汇报"核实或运行受阻"，折叠行不能另说"工人在问"。
  ['1 个任务：推送发布 核实或运行受阻，等你处理。', task({ status: 'completed', ticket_status: 'waiting_user' }), [{ id: 'q', kind: 'question', ref_id: 'd', body: { question: '要不要保留旧接口？' }, status: 'open', created_at: '' } as InboxItem], '1 个任务：推送发布 任务受阻，待处理。', []],
  ['1 个任务：推送发布 等待开工。', task({ status: 'queued', ticket_status: 'open' }), [], '1 个任务：推送发布 等待开工。', []],
])('汇报句和折叠行同一句：%s', (raw, view, items, sentence, evidence) => {
  const report = reportSentence(raw, ['推送发布', '推送']);
  expect(report).toEqual({ text: sentence, evidence });
  expect(report?.text).toBe(`1 个任务：推送发布 ${conclusionText(conclusionOf(view, items))}。`);
  expect(report?.text).not.toMatch(/[（(]/);
});
it('第 233 条：等你标完成的票折叠行和汇报句都说"已交付"；标完成后、丢弃后、失败不算', () => {
  const ended = (over: Partial<TaskView>) => conclusionText(conclusionOf(task({ status: 'completed', ticket_status: 'ended', ...over }), []));
  expect(ended({ outcome: 'done' })).toBe('已交付');
  expect(ended({ outcome: 'end' as TaskView['outcome'] })).toBe('已交付');
  expect(ended({ outcome: 'done', accepted_at: '2026-11-08' })).toBe('已完成');
  expect(ended({ outcome: 'done', branch_discarded_at: '2026-11-08' })).toBe('分支已丢弃');
  expect(ended({ outcome: 'failed' })).toBe('未完成');
  for (const raw of ['1 个任务：推送发布 完成了。', '1 个任务：推送发布 已结束，未核实为 done。']) expect(reportSentence(raw, ['推送发布'])?.text).not.toMatch(/完成了|没核实/);
});
it('代码主线改过的状态原文也认得（第 177 条）', () => {
  expect(reportSentence('1 个任务：浏览器任务 已结束，还没核实结果。', ['浏览器任务'])?.text).toBe('1 个任务：浏览器任务 已交付。');
  expect(reportSentence('1 个任务：浏览器任务 卡住了：核实或运行受阻，等你处理。', ['浏览器任务'])?.text).toBe('1 个任务：浏览器任务 任务受阻，待处理。');
  expect(reportSentence('1 个任务：浏览器任务 工人在问你问题，等你回答。', ['浏览器任务'])?.text).toBe('1 个任务：浏览器任务 任务受阻，待处理。');
});
it('多任务按已知任务名切开；切不准时整句保留、只拆括号', () => {
  expect(reportSentence('2 个任务：慢慢整理文档 在执行，推送发布 等你处理 push（M3 只能拒绝）。', ['慢慢整理文档', '推送发布'])?.text).toBe('2 个任务：慢慢整理文档 执行中，推送发布 待批准推送代码。');
  expect(reportSentence('2 个任务：A 在执行，B 等你处理 push（M3 只能拒绝）。', [])).toEqual({ text: '2 个任务：A 在执行，B 等你处理 push。', evidence: ['M3 只能拒绝'] });
  expect(reportSentence('任务已经派出去了。', ['A'])).toBeNull();
});
it('b 待你处理一句谁要做什么：审批说推到哪个分支，提问给原话，告警说卡在哪一步', () => {
  expect(inboxSentence(approval('push', 'git push origin yuan/login'))).toBe('fake 请求推送到 yuan/login 分支');
  expect(inboxSentence(approval('push'))).toBe('fake 请求推送到 yuan/t 分支');
  const base = { id: 'q', ref_id: 'd', status: 'open' as const, created_at: '', context: { task_title: '修登录页', worker: 'fake', worktree: null, branch: null } };
  expect(inboxSentence({ ...base, kind: 'question', body: { question: '登录失败要不要保留旧的错误码？' } })).toBe('fake 问：登录失败要不要保留旧的错误码？');
  expect(inboxSentence({ ...base, kind: 'alert', body: { type: 'completion_failed', evidence: { verification: [{ criterion: 'new_commit', status: 'pass' }, { criterion: 'tests_pass', status: 'fail' }] } } })).toBe('核实未通过：测试通过');
  expect(inboxSentence({ ...base, kind: 'alert', body: '任务分发失败，已尝试 5 次' })).toBe('派发失败：任务分发失败，已尝试 5 次');
  expect(inboxSentence({ ...base, kind: 'alert', body: [{ name: 'refs/heads/main' }] })).toBe('卡在对账这一步，仓库里有本任务以外的变化：refs/heads/main');
  expect(inboxSentence({ ...base, kind: 'alert', body: { type: 'credentials' } })).toBe('fake 需要凭据，请自行授权');
});
it('a 折叠行最近一步和线程步骤同口径：没有工具标题就是 null，不说"工具有进展"', () => {
  const ev = (id: number, kind: string, payload: unknown) => ({ id, assignment_id: 'a', kind, payload: JSON.stringify(payload), at: '' });
  expect(latestLine([ev(1, 'init_verified', { model: 'fake-default' }), ev(2, 'tool_result', { toolCallId: 'c', status: 'completed' })])).toBeNull();
  expect(stepEntries([ev(1, 'permission_denied', { request: { toolCall: { title: 'Bash' } }, reason: 'x' })]).map(e => e.text)).toEqual(['已拒绝：Bash（x）']);
});
it('完成汇报后面的「工人说」和汇报句分开；别的消息整条不动', () => {
  const raw = '2 个任务：A 完成了，B 失败了。\n\n「A」工人说（未核实）：改了登录按钮的颜色。\n「B」工人说（未核实）：依赖装不上。';
  const { sentence, said } = splitReport(raw);
  expect(said).toEqual(['「A」工人说（未核实）：改了登录按钮的颜色。', '「B」工人说（未核实）：依赖装不上。']);
  expect(reportSentence(sentence, ['A', 'B'])?.text).toBe('2 个任务：A 已交付，B 未完成。');
  const reply = '1 个任务：A 完成了。\n\n另外我看了下日志。';
  expect(splitReport(reply)).toEqual({ sentence: reply, said: [] });
});

it('被后一单用到的票：折叠行说「并入下一步」，已完成和丢弃优先；「交付了」按已交付处理', () => {
  const ended = (over: Partial<TaskView>) => conclusionOf(task({ status: 'completed', ticket_status: 'ended', outcome: 'done', ...over }), []);
  expect(ended({ used_by: 'tkt-b' })).toEqual({ kind: 'used' });
  expect(conclusionText(ended({ used_by: 'tkt-b' }))).toBe('并入下一步');
  expect(conclusionText(ended({ used_by: 'tkt-b', accepted_at: 'x' }))).toBe('已完成');
  expect(conclusionText(ended({ used_by: 'tkt-b', branch_discarded_at: 'x' }))).toBe('分支已丢弃');
  expect(reportSentence('1 个任务：整理资料 交付了。', ['整理资料'])?.text).toBe('1 个任务：整理资料 已交付。');
});
