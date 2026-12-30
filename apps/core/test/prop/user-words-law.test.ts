import { expect, it } from 'vitest';
import { ACTION_CATEGORIES, actionLabel, type ReportTask, type ResultCardResponse, type Steer } from '@yuan/shared';
import { planReport, statusText } from '../../src/ledger/reports.ts';
import { steerWording } from '../../src/ledger/steers.ts';
import { resultCard, type GitRead } from '../../src/ui/result-card.ts';
import { fixture } from '../m3-fixture.ts';
import { everyOne, forAll, product, type Draw } from './kit.ts';

// 里程碑号和账本里的英文键名；git 命令写在依据里的那些（git log、ls-remote）是主人要看的原样命令。
const INTERNAL = /(?<![A-Za-z_-])(M[0-9]|Mandate|push|done|end|mandate|tests_not_run)(?![A-Za-z_-])/i;
const ACTIONS = [...new Set([...ACTION_CATEGORIES, 'install_software', 'worker_permission', 'steer_action'])];
const flag = [false, true] as const;

it('结果卡每一行的话和依据来源，不论怎么组合都不带内部词', () => {
  const f = fixture();
  const db = f.ledger.db;
  const a = f.latest();
  db.prepare("UPDATE sessions SET cwd=?,branch='yuan/law',baseline='abc1234def' WHERE id=?").run(f.repo, a.session_id);
  db.prepare("UPDATE tickets SET status='ended',outcome='done' WHERE id=?").run(f.ticket.id);
  const mandate = JSON.parse((db.prepare('SELECT mandate FROM tickets WHERE id=?').get(f.ticket.id) as { mandate: string }).mandate) as object;
  const rowsSeen = new Set<string>();
  const n = everyOne(product([undefined, 'repo_unconfigured', 'repo_exempt'], [undefined, '端口不可用'], [undefined, 'pass', 'fail', 'skipped'], [undefined, 'pass', 'fail', 'unsure'], flag, ['none', 'remote', 'pushed']), ([notRun, reason, fact, verdict, denied, remote]) => {
    db.exec('SAVEPOINT s');
    db.prepare('UPDATE tickets SET mandate=? WHERE id=?').run(JSON.stringify({ ...mandate, tests_not_run: notRun, tests_not_run_reason: reason }), f.ticket.id);
    if (fact) db.prepare("INSERT INTO inbound (id,source,thread_id,ticket_id,body,processed,created_at) VALUES ('w','worker','thr-main',?,?,1,'2026-11-08T00:00:00Z')")
      .run(f.ticket.id, JSON.stringify({ report_managed: true, verification: [{ criterion: 'tests_pass', status: fact, reason: '原因' }] }));
    if (verdict) db.prepare("INSERT INTO worker_events (assignment_id,kind,payload,at) VALUES (?,'verify',?,'2026-11-08T00:00:00Z')").run(a.id, JSON.stringify({ verdict, checks: [{ check: { kind: 'judge', rubric: '可用' }, status: verdict === 'unsure' ? 'unknown' : verdict, reason: '原因' }], tamper: verdict === 'fail' ? ['a.test.ts'] : [] }));
    if (denied) db.prepare("INSERT INTO approvals (id,ticket_id,action,detail,status,decided_at) VALUES ('d',?,'worker_permission',?,'denied','2026-11-08T00:00:00Z')").run(f.ticket.id, JSON.stringify({ action: 'push', text: '推送代码' }));
    const git: GitRead = (_cwd, args) => args[0] === 'remote' ? (remote === 'none' ? '' : 'origin') : args[0] === 'ls-remote' ? (remote === 'pushed' ? 'abc refs/heads/yuan/law' : '')
      : args[0] === 'rev-list' ? '1' : args.includes('--shortstat') ? '1 file changed, 1 insertion(+)' : args[0] === 'status' ? ' M a' : 'x';
    const card = resultCard(f.ledger, f.ticket.id, git) as ResultCardResponse;
    for (const row of [...card.did, ...card.not]) {
      rowsSeen.add(row.id);
      expect(row.text).not.toMatch(INTERNAL);
      expect(row.source.replace(/^git [-\w. /]+/, '')).not.toMatch(INTERNAL);
    }
    expect(card.summary).not.toMatch(INTERNAL);
    db.exec('ROLLBACK TO s'); db.exec('RELEASE s');
  });
  expect(n).toBe(576);
  expect([...rowsSeen].sort()).toEqual(['commits', 'denied', 'files', 'push', 'tamper', 'tests', 'uncommitted', 'verify']);
});

const base: ReportTask = { id: 'a', title: '接新接口', status: 'running', outcome: null, report_mode: 'phase' };
const OUTCOMES = ['done', 'end', 'failed', 'cancelled', null] as const;

it('汇报里的现状句：动作、状态、标记任意组合都不带内部词', () => {
  const axes = product(ACTIONS, ['open', 'running', 'waiting_user', 'ended'] as const, OUTCOMES, flag, flag, flag, flag);
  const n = everyOne(axes, ([action, status, outcome, a, b, c, e]) => {
    const t: ReportTask = { ...base, status, outcome: status === 'ended' ? outcome : null, ...(a && { unknown: true, stopping: c }),
      ...(b && { user_denied_actions: [action], delegation_pending: e }), ...(c && { approval: `${action}、merge`, question_open: e }),
      ...(e && { denied_actions: [action], blocked_actions: [{ action, attempted: a }] }), ...(outcome === 'done' && { tests_not_run: '未跑测试：没配置测试命令' }) };
    expect(statusText(t)).not.toMatch(INTERNAL);
    expect(actionLabel(action)).not.toBe(action);
  });
  expect(n).toBe(ACTIONS.length * 4 * 5 * 16);
});

it('多个任务合报、补一句各状态，拼出来的话不带内部词', async () => {
  const task = (d: Draw): ReportTask => {
    const action = d.pick(ACTIONS); const status = d.pick(['open', 'running', 'waiting_user', 'ended'] as const);
    return { ...base, title: '任务', status, outcome: status === 'ended' ? d.pick(OUTCOMES) : null,
      ...(d.bool() && { approval: action }), ...(d.bool() && { user_denied_actions: [action] }), ...(d.bool() && { blocked_actions: [{ action, attempted: d.bool() }] }), ...(d.bool() && { stopping: true }) };
  };
  let spoken = 0;
  await forAll((d) => ({ tasks: d.list(task, 1, 4).map((t, i) => ({ ...t, id: `t${i}` })), status: d.pick(['recorded', 'cancelling', 'delivered', 'adopted', 'blocked', 'refused', 'dropped', 'failed'] as Steer['status'][]), reason: d.pick([null, '投递结果未知', '转交失败']) }), ({ tasks, status, reason }) => {
    const text = planReport(tasks, tasks.map((t, i) => ({ id: i + 1, ticket_id: t.id, category: 'blocked' as const, at: 0 })), 0, 1)?.text;
    if (text) spoken++;
    expect(`${text ?? ''}\n${steerWording({ status, reason })}`).not.toMatch(INTERNAL);
  }, { runs: 500 });
  expect(spoken).toBe(500);
});
