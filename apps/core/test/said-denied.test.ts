// 权限里把某类动作设成「禁止」：派工时带着主人原话（floor_allowed）也不能做。以合并为例。
import { execFileSync, spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { normalizePermissionPolicy, type PolicyEffect, type WorkerStart } from '@yuan/shared';
import { acceptInput } from '../src/agent/input.ts';
import { taskTools } from '../src/agent/tools/tasks.ts';
import type { YuanApi } from '../src/agent/types.ts';
import { setSetting } from '../src/settings/store.ts';
import { fixture } from './m3-fixture.ts';
import { present, waitFor } from './helpers.ts';
import { platform } from '../src/platform/index.ts';

type F = ReturnType<typeof fixture>;
const g = (cwd: string, args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@localhost', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const setMerge = (f: F, merge: PolicyEffect) => setSetting(f.ledger, 'permissions.policy', normalizePermissionPolicy({ rules: { merge } as never }));
const saidMerge = (f: F) => f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.floor_allowed',json('[\"merge\"]'),'$.asked','合并到 main 分支') WHERE id=?").run(f.ticket.id);

describe('放开档工人真跑 git merge', () => {
  it.each([
    { merge: 'ask' as const, merged: true },
    { merge: 'deny' as const, merged: false },
  ])('合并设成 $merge：提交合进去 = $merged', async ({ merge, merged }) => {
    const f = fixture('commit');
    f.workers.sandbox = false;
    saidMerge(f);
    setMerge(f, merge);
    const side = g(f.repo, ['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'side']);
    g(f.repo, ['branch', 'side', side]);
    await f.auth();
    await f.execute('start_assignment');
    await waitFor(() => f.latest().status === 'completed');
    const cwd = present(f.tickets.session(f.latest().session_id).cwd);
    // 用工人进程实际拿到的环境，照它的 Bash 那样先 source 垫片再跑。
    const env = present(f.rows().find((r) => r.kind === 'env')).env as NodeJS.ProcessEnv;
    const r = spawnSync(platform.shell.sh(), ['-c', '. "$CLAUDE_ENV_FILE"; git merge --no-edit side'], { cwd, env, encoding: 'utf8' });
    expect(r.status === 0, r.stderr).toBe(merged);
    expect(g(cwd, ['log', '--format=%H']).split('\n').includes(side)).toBe(merged);
    expect((env.YUAN_FLOOR_ALLOW ?? '').split(',').includes('merge')).toBe(merged);
  });
});

const request = { toolCall: { name: 'Bash', rawInput: { command: 'git merge side' } } };
const cards = (f: F) => f.ledger.db.prepare("SELECT 1 FROM approvals WHERE status IN ('pending','approved')").all();
async function live(sandbox: boolean, merge: PolicyEffect, extra: { push?: PolicyEffect; publish?: PolicyEffect } = {}) {
  let ask: WorkerStart['onPermission'] | undefined;
  const f = fixture('silent', (input, adapter) => { ask = input.onPermission; return adapter.start(input); });
  f.workers.sandbox = sandbox;
  saidMerge(f);
  setSetting(f.ledger, 'permissions.policy', normalizePermissionPolicy({ rules: { merge, ...extra } } as never));
  await f.auth();
  await f.execute('start_assignment');
  return { f, ask: (command?: string) => present(ask)(command === undefined ? request : { toolCall: { name: 'Bash', rawInput: { command } } }, true) };
}

describe('工人发来合并的权限请求', () => {
  it.each([{ tier: '放开档', sandbox: false }, { tier: '沙盒档', sandbox: true }])('$tier：先放行；一轮中途改成「禁止」后拒掉，不出等批准的卡', async ({ sandbox }) => {
    const { f, ask } = await live(sandbox, 'ask');
    expect(await ask()).toMatchObject({ allow: true });
    setMerge(f, 'deny');
    expect(await ask()).toMatchObject({ allow: false });
    expect(cards(f)).toHaveLength(0);
  });

  it.each([{ tier: '放开档', sandbox: false }, { tier: '沙盒档', sandbox: true }])('$tier：开工时就是「禁止」：拒掉，不出卡', async ({ sandbox }) => {
    const { f, ask } = await live(sandbox, 'deny');
    expect(await ask()).toMatchObject({ allow: false });
    expect(cards(f)).toHaveLength(0);
  });
});

describe('一条命令里夹着「禁止」的动作', () => {
  it.each([
    { tier: '放开档', sandbox: false, denied: 'push' as const, command: 'git merge side && git push origin HEAD' },
    { tier: '沙盒档', sandbox: true, denied: 'push' as const, command: 'git merge side && git push origin HEAD' },
    { tier: '放开档', sandbox: false, denied: 'publish' as const, command: 'gh pr merge 1 && npm publish' },
    { tier: '沙盒档', sandbox: true, denied: 'publish' as const, command: 'gh pr merge 1 && npm publish' },
  ])('$tier：$command（$denied 禁止）整条拒掉，不出卡；单独合并仍放行', async ({ sandbox, denied, command }) => {
    const { f, ask } = await live(sandbox, 'ask', { [denied]: 'deny' });
    expect(await ask(command)).toMatchObject({ allow: false });
    expect(cards(f)).toHaveLength(0);
    expect(await ask()).toMatchObject({ allow: true });
  });
});

describe('dispatch_task 的回执', () => {
  async function dispatch(merge: PolicyEffect) {
    const f = fixture('commit');
    setMerge(f, merge);
    const said = acceptInput({ writer: f.writer, ledger: f.ledger, yuan: { kick() {} } as unknown as YuanApi }, { source: 'chat', via: 'web', text: '做完合并到 main 分支' });
    const tool = present(taskTools({ status: { env: {}, apiModels: () => [] }, ledger: f.ledger, writer: f.writer, workers: f.workers, dataDir: f.d, deviceId: 'mac', turnId: `turn-${said.event_id}`, threadId: 'main', wake: () => {}, updated: () => {} })[0]);
    return (await tool.execute('call', { title: 'x', goal: 'g', repo: f.repo, worker: 'fake', actions: ['merge'], asked: '合并到 main 分支' })).details as { ok: boolean; text: string };
  }

  it('没设「禁止」：说工人能直接合并', async () => {
    const r = await dispatch('ask');
    expect(r.ok).toBe(true);
    expect(r.text).toContain('能直接合并');
  });

  it('合并设成「禁止」：不说能直接合并，说清是禁止', async () => {
    const r = await dispatch('deny');
    expect(r.ok).toBe(true);
    expect(r.text).not.toContain('能直接合并');
    expect(r.text).toContain('禁止');
  });
});
