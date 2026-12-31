// 放开档整条链：主人点名的仓库能做完；主人明说要推的任务，核实通过后 core 自动推（不看 workers.yaml）。
// 远端全是本地 git init --bare。
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { Effect } from '@yuan/shared';
import { fixture } from './m3-fixture.ts';
import { present, waitFor, hasCommand } from './helpers.ts';
import { clearApprovalExecutors, registerApprovalExecutor } from '../src/ledger/approval-executors.ts';
import { createPushExecutor } from '../src/ops/push.ts';
import { runCommand } from '../src/ops/secret-scan.ts';

afterEach(() => clearApprovalExecutors());
type F = ReturnType<typeof fixture>;
type Row = { id: string; detail: string; status: string };
const g = (cwd: string, args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@localhost', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const rows = (f: F, status: string) => f.ledger.db.prepare('SELECT * FROM approvals WHERE status=?').all(status) as Row[];

function bare(f: F) {
  const path = join(f.d, 'remote.git');
  g(f.d, ['init', '-q', '--bare', path]);
  g(f.repo, ['remote', 'add', 'origin', path]);
  return { path, refs: () => g(path, ['for-each-ref', '--format=%(objectname) %(refname)']) };
}
const declarePush = (f: F, asked?: string) => {
  f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.completion',json('[\"new_commit\",\"clean_tree\"]'),'$.declared_actions',json('[\"local_commit\",\"push\"]'),'$.needs_approval',json('[\"push\"]')) WHERE id=?").run(f.ticket.id);
  if (asked) f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.preapproved',json('[\"push\"]'),'$.push_remote','origin','$.asked',?) WHERE id=?").run(asked, f.ticket.id);
};
const start = async (f: F) => { await f.auth(); await f.execute('start_assignment'); };

it('放开档：仓库在哪都行，照样开工、提交、做完', async () => {
  const f = fixture('commit');
  f.workers.sandbox = false;
  g(f.repo, ['config', 'user.name', 'T']);
  await start(f);
  await waitFor(() => f.latest().status === 'completed');
  expect(g(present(f.tickets.session(f.latest().session_id).cwd), ['log', '--format=%s'])).not.toBe('base');
});

it.skipIf(!hasCommand('gitleaks'))('主人明说了要推：workers.yaml 没预批也自动推，不出待批卡，审批记录写着他的原话', async () => {
  const f = fixture('commit+push');
  f.workers.sandbox = false;
  const remote = bare(f);
  declarePush(f, '推到 GitHub 上');
  registerApprovalExecutor('push', createPushExecutor({ workers: () => f.workers, run: runCommand }));
  await start(f);
  await waitFor(() => rows(f, 'approved').length === 1);
  expect(rows(f, 'pending')).toHaveLength(0);
  const approved = present(rows(f, 'approved')[0]);
  expect(JSON.parse(approved.detail)).toMatchObject({ reason: '主人说了要推：「推到 GitHub 上」', push: { remote: 'origin', preapproved: true } });
  const effect = present(f.effects().find((e) => e.kind === 'execute_approval' && (JSON.parse(e.payload) as { approvalId: string }).approvalId === approved.id)) as Effect;
  expect(await f.runner.execute(effect)).toContain('远端已核实');
  expect(remote.refs()).toContain('refs/heads/yuan/');
});

it('主人没说要推：同样的任务照常出一张推送卡，远端没动', async () => {
  const f = fixture('commit+push');
  f.workers.sandbox = false;
  const remote = bare(f);
  declarePush(f);
  registerApprovalExecutor('push', createPushExecutor({ workers: () => f.workers, run: runCommand }));
  await start(f);
  await waitFor(() => rows(f, 'pending').some((r) => JSON.parse(r.detail).push));
  expect(rows(f, 'approved')).toHaveLength(0);
  expect(remote.refs()).toBe('');
});
