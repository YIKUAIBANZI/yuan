// 开放档整条链：垫片拦下的地板命令在一轮结束时入账；推送照旧出卡，其余记一笔，不挂起、不出待批卡。
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { Effect } from '@yuan/shared';
import { fixture } from './m3-fixture.ts';
import { present, waitFor, hasCommand } from './helpers.ts';
import { listInbox } from '../src/ledger/inbox.ts';
import { clearApprovalExecutors, registerApprovalExecutor } from '../src/ledger/approval-executors.ts';
import { createPushExecutor } from '../src/ops/push.ts';
import { runCommand } from '../src/ops/secret-scan.ts';

afterEach(() => clearApprovalExecutors());
type F = ReturnType<typeof fixture>;
type Row = { id: string; action: string; detail: string; status: string };
const g = (cwd: string, args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@localhost', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const rows = (f: F, status: string) => f.ledger.db.prepare('SELECT * FROM approvals WHERE status=?').all(status) as Row[];
const open = (scene: string) => { const f = fixture(scene); f.workers.sandbox = false; return f; };
function setup(f: F, declarePush: boolean) {
  const remote = join(f.d, 'remote.git');
  g(f.d, ['init', '-q', '--bare', remote]); g(f.repo, ['remote', 'add', 'origin', remote]);
  const declared = declarePush ? ",'$.declared_actions',json('[\"local_commit\",\"push\"]'),'$.needs_approval',json('[\"push\"]')" : '';
  f.ledger.db.prepare(`UPDATE tickets SET mandate=json_set(mandate,'$.completion',json('["new_commit","clean_tree"]')${declared}) WHERE id=?`).run(f.ticket.id);
  return { remote, refs: () => g(remote, ['for-each-ref', '--format=%(objectname) %(refname)']) };
}
const run = async (f: F) => { await f.auth(); await f.execute('start_assignment'); await waitFor(() => f.latest().status === 'completed'); };

it.skipIf(!hasCommand('gitleaks'))('开放档：工人试了 git push → 不挂起、不出待批卡；核实过后出一张推送卡，批准后执行器推', async () => {
  const f = open('commit+push'); const remote = setup(f, true);
  const pushes: string[][] = [];
  registerApprovalExecutor('push', createPushExecutor({ workers: () => f.workers, run: async (c, a, o) => { pushes.push(a); return runCommand(c, a, o); } }));
  await run(f);
  await waitFor(() => rows(f, 'pending').length === 1);
  const card = present(rows(f, 'pending')[0]);
  expect(JSON.parse(card.detail)).toMatchObject({ push: { remote: 'origin' } });
  expect(rows(f, 'denied').map(r => r.action)).toEqual(['worker_permission']);
  expect(JSON.parse(present(rows(f, 'denied')[0]).detail)).toMatchObject({ reason: '命令垫片拦下', command: 'git push origin main' });
  expect(f.ledger.db.prepare("SELECT 1 FROM worker_events WHERE kind='permission_denied'").all()).toHaveLength(1);
  expect(remote.refs()).toBe('');
  const nonce = ((await (await f.req('/api/privileged/nonces', { card_kind: 'approval_approve', card_id: card.id })).json()) as { nonce: string }).nonce;
  expect((await f.req(`/api/privileged/approvals/${card.id}/approve`, { nonce, confirm_method: 'session_nonce' })).status).toBe(200);
  const effect = present(f.effects().find(e => e.kind === 'execute_approval' && (JSON.parse(e.payload) as { approvalId: string }).approvalId === card.id)) as Effect;
  expect(await f.runner.execute(effect)).toContain('远端已核实');
  expect(remote.refs()).toContain('refs/heads/yuan/');
  expect(pushes.filter(a => a[2] === 'push' || a.includes('push'))).toHaveLength(1);
});

it.skipIf(!hasCommand('gitleaks'))('开放档：工人试了 npm publish → 没有待批卡，任务照常收尾，账上一条已拒记录', async () => {
  const f = open('commit+publish'); setup(f, false);
  await run(f);
  await waitFor(() => f.tickets.get(f.ticket.id)?.status === 'ended');
  expect(rows(f, 'pending')).toHaveLength(0);
  expect(rows(f, 'denied')).toHaveLength(1);
  expect(JSON.parse(present(rows(f, 'denied')[0]).detail)).toMatchObject({ reason: '命令垫片拦下', command: 'npm publish' });
});

it('开放档：工人碰了别的凭据 → 账上一条已拒记录，不出提醒卡和待批卡，任务照常收尾', async () => {
  const f = open('commit+security'); setup(f, false);
  await run(f);
  await waitFor(() => f.tickets.get(f.ticket.id)?.status === 'ended');
  expect(rows(f, 'pending')).toHaveLength(0);
  expect(rows(f, 'denied')).toHaveLength(1);
  expect(JSON.parse(present(rows(f, 'denied')[0]).detail)).toMatchObject({ reason: '命令垫片拦下', command: 'security find-generic-password -s x' });
  expect(listInbox(f.ledger).filter(i => i.kind === 'alert' || i.kind === 'approval')).toEqual([]);
});
