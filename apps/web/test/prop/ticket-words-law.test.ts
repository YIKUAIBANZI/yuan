// 一张票、一个工人，在看板各处得是同一个说法、同一个名字。
import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, test } from 'vitest';
import type { BotView, CommandsResponse, InboxItem, PlanView, ReportTask, TaskView, WorkerView } from '@yuan/shared';
import { detectTrigger } from '@yuan/shared';
import { statusText } from '../../../core/src/ledger/reports.ts';
import { conclusionOf, conclusionText, parseClause, reportSentence } from '../../src/conclusion.ts';
import { awaitingDone, groupOf, statusOf } from '../../src/ui-state.ts';
import { chainLabel } from '../../src/workers.ts';
import { BotWorker } from '../../src/bot-pane.tsx';
import { RelayLine, relayLines } from '../../src/relay.tsx';
import { PlanPage } from '../../src/plan-page.tsx';
import { InboxCard } from '../../src/task-thread.tsx';
import { teamOf } from '../../src/waiting.ts';
import { buildSuggestions } from '../../src/composer-commands.ts';
import { everyOne, forAll, product } from '../../../core/test/prop/kit.ts';

const task = (over: Partial<TaskView> = {}): TaskView => ({ id: 't', rev: 1, report_mode: 'phase', title: '整理资料', assignment_ids: ['a'], worker: 'codex', branch: 'b', baseline: null, status: 'completed', ticket_status: 'ended', outcome: 'done', accepted_at: null, branch_discarded_at: null, steers: [], delegations: [], wording: { recorded: '已记录', delivered: null, confirmed: null }, events: [], ...over });

const ends = (held: boolean) => product(['open', 'running', 'waiting_user', 'ended'] as const, ['done', 'end', 'failed', 'cancelled', null] as const, [null, '2026-01-01'], [null, '2026-01-02'], [undefined, 'tkt-next'], ['completed', 'running', 'stopped', 'failed'] as const, [held]);
/** 独立的说法：票结束、做成了、没点完成、没丢、没被后一单接走，就是在等主人验收。 */
const waits = ([ticket, outcome, accepted, discarded, used]: readonly unknown[]) => ticket === 'ended' && (outcome === 'done' || outcome === 'end') && accepted === null && discarded === null && used === undefined;
const consistent = (seen: { n: number }) => (row: ReturnType<typeof ends> extends Generator<infer R> ? R : never) => {
  const [ticket, outcome, accepted, discarded, used, status, held] = row;
  const view = task({ ticket_status: ticket, outcome: outcome as TaskView['outcome'], accepted_at: accepted, branch_discarded_at: discarded, status, ...(used && { used_by: used }), ...(held && { plan: { id: 'p', key: 'a', held: true } }) });
  const expected = waits(row);
  if (expected) seen.n++;
  const folded = conclusionText(conclusionOf(view, [])) === '已交付';
  expect(folded).toBe(expected);
  expect(statusOf(view, []).text === '已交付').toBe(expected);
  expect(awaitingDone(view)).toBe(expected);
  if (ticket === 'ended') expect(groupOf(view, [])).toBe('ended');
};

it('不在清单里的票：折叠行、线程头、验收钮对「是否等验收」说法一致', () => {
  const seen = { n: 0 };
  expect(everyOne(ends(false), consistent(seen))).toBe(4 * 5 * 2 * 2 * 2 * 4);
  expect(seen.n).toBe(8);
});

test.fails('清单里压着等整单验收的票，折叠行和线程头说法也一致（反例：折叠行说已交付，线程头说已结束）', () => {
  everyOne(ends(true), (row) => {
    const [ticket, outcome, accepted, discarded, used, status] = row;
    const view = task({ ticket_status: ticket, outcome: outcome as TaskView['outcome'], accepted_at: accepted, branch_discarded_at: discarded, status, ...(used && { used_by: used }), plan: { id: 'p', key: 'a', held: true } });
    expect(conclusionText(conclusionOf(view, [])) === '已交付').toBe(statusOf(view, []).text === '已交付');
  });
});

const report = (over: Partial<ReportTask & { paused: boolean; pausing: boolean; faults: string }>): ReportTask => ({ id: 't', title: '整理资料', status: 'running', outcome: null, report_mode: 'phase', ...over });
const flag = <T>(v: T) => [undefined, v] as const;
function* states() {
  for (const [status, outcome, plain] of product(['open', 'running', 'waiting_user', 'ended'] as const, ['done', 'end', 'failed', 'cancelled', null] as const, flag(true)))
    yield report({ status, outcome, plain });
  for (const [status, delegation_pending, stopping, blocked_actions, approval, question_open] of product(['open', 'running', 'waiting_user'] as const, flag(true), flag(true), flag([{ action: 'push', attempted: true }]), flag('push、merge'), flag(true)))
    yield report({ status, delegation_pending, stopping, blocked_actions, approval, question_open });
  for (const [unknown, denied_actions, user_denied_actions, status] of product(flag(true), flag(['push']), flag(['deploy']), ['open', 'running'] as const))
    yield report({ unknown, denied_actions, user_denied_actions, status });
  for (const [plain, faults, test_edits, tests_not_run] of product(flag(true), flag('a.md 打不开'), flag(['a.test.ts']), flag('没跑测试（仓库没配置测试命令）')))
    yield report({ status: 'ended', outcome: 'done', plain, faults, test_edits, tests_not_run });
}

it('core 汇报里能出的状态句（暂停、卡在核实、额度除外）看板都认得，且和「结束没结束」对得上', () => {
  let ended = 0;
  const n = everyOne(states(), (t) => {
    const clause = statusText(t);
    const got = parseClause(clause).conclusion;
    expect(got, clause).not.toBeNull();
    const kind = (got as { kind: string }).kind;
    if (t.status === 'ended') { ended++; expect(kind, clause).toBe(t.outcome === 'failed' ? 'failed' : t.outcome === 'cancelled' ? 'cancelled' : 'awaiting'); }
    else expect(['awaiting', 'done', 'accepted'], clause).not.toContain(kind);
  });
  expect(n).toBeGreaterThan(150);
  expect(ended).toBeGreaterThan(20);
});

test.fails('core 能出的每一种状态句看板都认得（反例：已暂停、正在暂停、停在核实、额度提示认不出）', () => {
  everyOne([report({ paused: true }), report({ pausing: true }), report({ status: 'waiting_user', stuck: ['测试没过', '工作区不干净'] }), report({ status: 'waiting_user', worker_quota: { message: 'codex 额度用完，5 点恢复' } as never })], (t) => {
    expect(parseClause(statusText(t)).conclusion).not.toBeNull();
  });
});

test.fails('卡在两条核实上的汇报句还说得出「等你处理」（反例：第二条起连同「等你处理」都被收进依据）', () => {
  const clause = statusText(report({ status: 'waiting_user', stuck: ['测试没过', '工作区不干净'] }));
  expect(reportSentence(`1 个任务：整理资料 ${clause}。`, ['整理资料'])?.text).toContain('等你处理');
});

const names = (d: Parameters<Parameters<typeof forAll>[0]>[0]) => {
  const id = `api-${d.text(['0', '3', 'a', 'f'], 4)}9c`;
  return { id, label: d.pick(['qwen4-max', 'codex', '我的模型', 'claude', 'kimi k3']) };
};
const el = <P,>(c: FunctionComponent<P>, props: P) => renderToStaticMarkup(createElement(c as FunctionComponent<object>, props as object));
const noop = () => {};

it('自定义工人在清单、接力行、群聊、专岗、接管链、等待名单里只露名字不露内部号', async () => {
  await forAll(names, ({ id, label }) => {
    const workerLabel = (x: string) => x === id ? label : x;
    const step = { key: 'a', title: '第一步', expect: '', worker: id, model: null, effort: null, after: [], status: 'running' as const, ticket_id: null, redo_of: null, note: null, started_at: '2026-01-01T00:00:00Z', asks: [{ at: '2026-01-01T00:00:01Z', question: '行吗', to: null, answer: '行' }] };
    const plan = { id: 'p', turn_id: 't', title: '清单', status: 'active', stop_reason: null, rev: 1, revisions: [], steps: [step] } as PlanView;
    const bot = { id: 'b', name: '小研', worker: id } as BotView;
    const workers = [{ name: id, status: { ok: true, word: '' } } as WorkerView];
    const shown = [
      el(PlanPage, { plan, name: '元', read: async () => new Response('{}'), onBack: noop, onTask: noop, onFile: noop, onSay: noop, workerLabel }),
      el(RelayLine, { plan, name: '元', workerLabel, onOpen: noop }),
      el(BotWorker, { bot, bots: {} as never, workers, workerLabel }),
      chainLabel({ worker: id, chain: ['claude-code', id] }, workerLabel),
      relayLines(plan, '元', workerLabel).map(l => `${l.who} ${l.to} ${l.text}`).join(),
      teamOf({ loose: [], running: [], pending: [], ended: [], itemsOf: () => [] }, [plan], [], [], () => [], workerLabel).names.join(),
    ];
    // 头像按内部号取图，属性里带着它不算露出来。
    for (const out of shown) expect(out.replace(/<[^>]*>/g, ' ')).not.toContain(id);
    for (const out of shown.slice(0, 5)) expect(out).toContain(label);
  }, { runs: 40 });
});

it('@ 补全里每个自定义工人都带着它的名字，提交用的还是内部号', async () => {
  await forAll(names, ({ id, label }) => {
    const catalog: CommandsResponse = { commands: [], participants: [{ id, label: id, kind: 'worker', description: `子 agent · ${label}`, default_model: id, models: [{ id, label, efforts: [] }] }] };
    const [item] = buildSuggestions(detectTrigger('@', 1, catalog), catalog);
    expect(`${item?.badge} ${item?.description}`).toContain(label);
    expect(item?.value).toBe(id);
  }, { runs: 40 });
});

test.fails('待处理卡的读屏标题里也只露名字（反例：「整理资料 · api-1a2b9c 请求推送代码」）', () => {
  const item = { id: 'i', kind: 'approval', ref_id: 'a', body: {}, status: 'open', created_at: '', context: { task_title: '整理资料', worker: 'api-1a2b9c', worktree: null, branch: null },
    approval: { id: 'a', ticket_id: 't', action: 'worker_permission', status: 'pending', decided_at: null, detail: { action: 'push' } } } as unknown as InboxItem;
  const out = el(InboxCard, { item, read: async () => new Response('{}'), changed: noop, workerLabel: () => 'qwen4-max' });
  expect(out).not.toContain('api-1a2b9c');
});
