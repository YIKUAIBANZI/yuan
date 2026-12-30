// 权限里把推送设成「禁止」：哪条路都不推，任务照常做完，汇报说清没推、改动在哪个分支。
// 远端全是本地 git init --bare。
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dump } from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizePermissionPolicy, type Effect, type PolicyEffect } from '@yuan/shared';
import { startMcp } from '../src/agent/mcp.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import { clearApprovalExecutors, registerApprovalExecutor } from '../src/ledger/approval-executors.ts';
import { listInbox } from '../src/ledger/inbox.ts';
import { createPushExecutor } from '../src/ops/push.ts';
import { runCommand } from '../src/ops/secret-scan.ts';
import { setSetting } from '../src/settings/store.ts';
import { fixture } from './m3-fixture.ts';
import { present, waitFor } from './helpers.ts';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { clearApprovalExecutors(); for (const c of cleanups.splice(0)) await c(); });
type F = ReturnType<typeof fixture>;
type Row = { id: string; detail: string; status: string };
const g = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const setPush = (f: F, push: PolicyEffect) => setSetting(f.ledger, 'permissions.policy', normalizePermissionPolicy({ rules: { push } as never }));
const rows = (f: F) => f.ledger.db.prepare('SELECT * FROM approvals ORDER BY rowid').all() as Row[];
const open = (f: F) => rows(f).filter((r) => r.status === 'pending' || r.status === 'approved');
const branch = (f: F) => present(f.tickets.session(f.latest().session_id).branch);
const told = (f: F) => f.ledger.pending().filter((i) => i.source === 'worker').map((i) => (JSON.parse(i.body) as { result: string }).result).at(-1) ?? '';
const execOf = (f: F, id: string) => present(f.effects().find((e) => e.kind === 'execute_approval' && (JSON.parse(e.payload) as { approvalId: string }).approvalId === id)) as Effect;

/** 一张声明了推送的任务，origin 是本地裸仓库，执行器是真的。preapproved：仓库开着自动推送；asked：主人派活时明说了要推。 */
function rig(scene: string, o: { preapproved?: true; asked?: string; sandbox?: true } = {}) {
  const f = fixture(scene);
  f.workers.sandbox = o.sandbox === true;
  const remote = join(f.d, 'remote.git');
  g(f.d, ['init', '-q', '--bare', remote]);
  g(f.repo, ['remote', 'add', 'origin', remote]);
  const more = { completion: ['new_commit', 'clean_tree'], declared_actions: ['local_commit', 'push'], needs_approval: ['push'],
    ...((o.preapproved || o.asked) && { preapproved: ['push'], push_remote: 'origin' }), ...(o.asked && { asked: o.asked }) };
  f.ledger.db.prepare('UPDATE tickets SET mandate=json_patch(mandate,?) WHERE id=?').run(JSON.stringify(more), f.ticket.id);
  if (o.preapproved) f.workers.push[f.repo] = { remote: 'origin', preapprove: true };
  registerApprovalExecutor('push', createPushExecutor({ workers: () => f.workers, run: runCommand }));
  return { f, refs: () => g(remote, ['for-each-ref']) };
}
const work = async (f: F) => { await f.auth(); await f.execute('start_assignment'); await waitFor(() => f.latest().status === 'completed'); };
const doneUnpushed = (f: F) => {
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'done' });
  expect(told(f)).toContain(`推送在权限里设成了「禁止」，没推，改动在分支 ${branch(f)}`);
};

describe('任务完成后', () => {
  it.each([
    { name: '仓库开着自动推送', o: { preapproved: true as const } },
    { name: '主人派活时说过要推', o: { asked: '推到 GitHub 上' } },
    { name: '本来要出推送卡', o: {} },
  ])('$name：不推、不出卡，任务做完并说清在哪个分支', async ({ o }) => {
    const { f, refs } = rig('commit+push', o);
    setPush(f, 'deny');
    await work(f);
    expect(open(f)).toHaveLength(0);
    expect(f.effects().filter((e) => e.kind === 'execute_approval')).toHaveLength(0);
    expect(refs()).toBe('');
    doneUnpushed(f);
  });

  it('自动推送已经排上、还没动手时改成「禁止」：不推，任务照常做完', async () => {
    const { f, refs } = rig('commit', { preapproved: true });
    await work(f);
    const approved = present(rows(f).find((r) => r.status === 'approved'));
    setPush(f, 'deny');
    await f.runner.execute(execOf(f, approved.id));
    expect(refs()).toBe('');
    doneUnpushed(f);
    // 没推不是出错：不留告警。
    expect(listInbox(f.ledger)).toHaveLength(0);
  });

  it('推送卡出了以后改成「禁止」，再点批准：不推，任务照常做完', async () => {
    const { f, refs } = rig('commit');
    await work(f);
    const card = present(rows(f).find((r) => r.status === 'pending'));
    setPush(f, 'deny');
    const { nonce } = await (await f.req('/api/privileged/nonces', { card_kind: 'approval_approve', card_id: card.id })).json() as { nonce: string };
    expect((await f.req(`/api/privileged/approvals/${card.id}/approve`, { nonce, confirm_method: 'session_nonce' })).status).toBe(200);
    await f.runner.execute(execOf(f, card.id));
    expect(refs()).toBe('');
    doneUnpushed(f);
  });

  it('任务没打算推：汇报里不提推送', async () => {
    const { f } = rig('commit');
    f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.declared_actions',json('[\"local_commit\"]'),'$.needs_approval',json('[]')) WHERE id=?").run(f.ticket.id);
    setPush(f, 'deny');
    await work(f);
    expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome: 'done' });
    expect(told(f)).not.toContain('推送');
  });
});

it('沙盒里的工人自己要推：当场拒绝，不出卡让主人批', async () => {
  const { f, refs } = rig('ask-push', { sandbox: true });
  setPush(f, 'deny');
  await f.auth();
  await f.execute('start_assignment');
  await waitFor(() => rows(f).length > 0);
  expect(rows(f).map((r) => r.status)).toEqual(['denied']);
  expect(refs()).toBe('');
});

it('派活时就告诉元做完不推', async () => {
  const { f } = rig('commit');
  setPush(f, 'deny');
  const tool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger: f.ledger, writer: f.writer, workers: f.workers, dataDir: f.d, deviceId: 'mac', turnId: 'turn-1', threadId: 'main', wake: () => {}, updated: () => {} } as never)[0]);
  f.workers.push[f.repo] = { remote: 'origin', preapprove: true };
  const r = (await tool.execute('call', { title: 'x', goal: 'g', repo: f.repo, worker: 'fake', actions: ['push'] })).details as { text: string; needs_approval: string[] };
  expect(r.text).toContain('推送在权限里设成了「禁止」，做完不推');
  expect(r.text).not.toContain('自动推送');
  expect(r.needs_approval).toEqual([]);
});

describe('GitHub 连接器直接往远端写提交', () => {
  const commit = { owner: 'o', repo: 'r', branch: 'main', message: 'm', path: 'a', content: 'x' };
  async function github() {
    const dataDir = mkdtempSync(join(tmpdir(), 'yuan-push-gh-'));
    mkdirSync(join(dataDir, 'config'));
    const log = join(dataDir, 'calls.log'); writeFileSync(log, '');
    const fake = fileURLToPath(new URL('./fakes/fake-github-mcp.ts', import.meta.url));
    writeFileSync(join(dataDir, 'config/mcp.yaml'), dump({ servers: { github: { command: process.execPath, args: [fake], env: { FAKE_GITHUB_LOG: log } } } }));
    let off = true;
    const hub = await startMcp({ callbackUrl: () => 'http://localhost/oauth/callback', dataDir, env: { PATH: process.env.PATH, HOME: dataDir }, log: () => undefined,
      approve: async () => ({ allow: true, reason: '' }), pushDenied: () => off });
    cleanups.push(() => hub.close());
    return { hub, calls: () => readFileSync(log, 'utf8'), allow: () => { off = false; } };
  }
  it.each(['push_files', 'create_or_update_file', 'delete_file'])('%s：不问也不执行；批过的旧卡也不执行；改回来就能用', async (name) => {
    const { hub, calls, allow } = await github();
    const args = name === 'push_files' ? { ...commit, files: [{ path: 'a', content: 'x' }] } : commit;
    expect(hub.gate('github', name, args)).toMatchObject({ block: expect.stringContaining('禁止') as string });
    expect(await hub.call('github', name, args, undefined, undefined, { approved: true })).toMatchObject({ isError: true, unsent: true });
    expect(calls()).toBe('');
    allow();
    expect(await hub.call('github', name, args)).toMatchObject({ isError: false });
  });
  it('不写提交的工具照常用', async () => {
    const { hub, calls } = await github();
    expect(hub.gate('github', 'create_branch', { owner: 'o', repo: 'r', branch: 'b' })).toBeNull();
    await hub.call('github', 'create_branch', { owner: 'o', repo: 'r', branch: 'b' });
    expect(calls()).toBe('create_branch\n');
  });
});
