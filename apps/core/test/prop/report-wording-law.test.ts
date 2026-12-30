import { expect, it } from 'vitest';
import type { ReportTask } from '@yuan/shared';
import { ACTION_CATEGORIES } from '@yuan/shared';
import { approvalMessage, severalText, sizeText } from '../../src/channels/approval-text.ts';
import { planReport, statusText } from '../../src/ledger/reports.ts';
import { precheck } from '../../src/policy/precheck.ts';
import { testWorkers } from '../helpers.ts';
import { everyOne, product } from './kit.ts';

// 内部词、任何带下划线的键名，都不该给主人看。
const INTERNAL = /(?<![A-Za-z_])(M3|M4|M5|Mandate|push|done|end)(?![A-Za-z_])|[a-z]+_[a-z_]+/i;
const ACTIONS = [...ACTION_CATEGORIES, 'install_software', 'external_tool', 'worker_permission', 'steer_action', 'task_grant'];
const FLAGS = ['paused', 'pausing', 'delegation_pending', 'stopping', 'blocked', 'approval', 'question_open', 'stuck', 'unknown', 'denied', 'userDenied'] as const;
const STATES = [['open', null], ['running', null], ['waiting_user', null], ['ended', null], ['ended', 'done'], ['ended', 'end'], ['ended', 'failed'], ['ended', 'cancelled']] as const;

const task = (status: string, outcome: string | null, mask: number, action: string): ReportTask => {
  const on = (flag: typeof FLAGS[number]) => (mask >> FLAGS.indexOf(flag) & 1) === 1;
  return { id: 'a', title: '接新接口', status, outcome, report_mode: 'phase',
    ...on('paused') && { paused: true }, ...on('pausing') && { pausing: true }, ...on('delegation_pending') && { delegation_pending: true }, ...on('stopping') && { stopping: true },
    ...on('blocked') && { blocked_actions: [{ action, attempted: true }, { action, attempted: false }] }, ...on('approval') && { approval: `${action}、merge` },
    ...on('question_open') && { question_open: true }, ...on('stuck') && { stuck: ['测试没过'] }, ...on('unknown') && { unknown: true },
    ...on('denied') && { denied_actions: [action] }, ...on('userDenied') && { user_denied_actions: [action] } } as ReportTask;
};

it('任务处在任何状态组合、卡在任何动作上，汇报那句话里都没有内部词和动作键名', () => {
  const bad = new Set<string>(); const said = new Set<string>();
  const n = everyOne(product(STATES, Array.from({ length: 1 << FLAGS.length }, (_, i) => i), ACTIONS), ([[status, outcome], mask, action]) => {
    const text = statusText(task(status, outcome, mask, action));
    said.add(text);
    if (INTERNAL.test(text)) bad.add(text);
  });
  expect([...bad]).toEqual([]);
  expect(n).toBe(STATES.length * 2048 * ACTIONS.length);
  expect(said.size).toBeGreaterThan(200);
});

it('多件任务合成一份汇报、渠道里的审批话，同样没有内部词和动作键名', () => {
  const texts: string[] = [];
  everyOne(ACTIONS, action => {
    const many = [...product(STATES, [0, 16, 32, 256, 512, 1024])].map(([[status, outcome], mask], i) => ({ ...task(status, outcome, mask, action), id: `t${i}`, title: `任务${i}` }));
    texts.push(planReport(many, many.map((t, i) => ({ id: i + 1, ticket_id: t.id, category: 'blocked' as const, at: 0 })), 0, 1)?.text ?? '');
    texts.push(approvalMessage('A1', { action: 'worker_permission', detail: JSON.stringify({ action }) }, '接新接口'));
    texts.push(approvalMessage('A1', { action, detail: '{}' }, '接新接口'));
    texts.push(severalText([{ code: 'A1', verb: action, title: '接新接口' }]));
  });
  expect(texts).toHaveLength(ACTIONS.length * 4);
  expect(texts.filter(t => t.length <= 10)).toEqual([]);
  expect(texts.filter(t => INTERNAL.test(t))).toEqual([]);
});

it('派工前因为动作被挡下时，理由里说的是动作的中文名', () => {
  const workers = testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath } }, {});
  let refused = 0;
  everyOne(product(ACTION_CATEGORIES, [false, true]), ([action, asked]) => {
    const got = precheck({ worker: 'fake', actions: [action], asked } as never, workers);
    if (got.ok || got.code !== 'action_forbidden') return;
    // 理由后半截是配置里写给人看的话；前半截的动作名不能是键名。
    refused++; expect(got.reason.split('：')[0]).not.toMatch(INTERNAL);
  });
  expect(refused).toBeGreaterThan(0);
});

it('微信里报的文件大小取整后满 1024 就进位', () => {
  for (const bytes of [1024 ** 2 - 600, 1024 ** 2 - 500, 1024 ** 2 - 1, 1024 ** 2]) expect(sizeText(bytes)).toMatch(/^(?:102[0-3] KB|1 MB)$/);
});
