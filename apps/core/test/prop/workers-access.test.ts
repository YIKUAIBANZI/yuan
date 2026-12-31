// 垫片拦下工人动凭据以后：要么当场说清怎么接着走，要么出一张批得了、批完生效的卡。
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { listInbox } from '../../src/ledger/inbox.ts';
import { decideApproval } from '../../src/ledger/approval-decide.ts';
import { installFloorShims, takeFloorLog } from '../../src/workers/floor-shims.ts';
import { fixture } from '../m3-fixture.ts';
import { present, waitFor } from '../helpers.ts';
import { everyOne, forAll, product, type Draw } from './kit.ts';
import { platform } from '../../src/platform/index.ts';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'yuan-prop-ax-')));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
// 假 security 排在垫片后面：真的那个会读主人的钥匙串，绝不能落到它。
const bin = join(dir, 'bin'); mkdirSync(bin);
writeFileSync(join(bin, 'security'), '#!/bin/sh\necho REAL\n'); chmodSync(join(bin, 'security'), 0o755);
const shims = installFloorShims(dir);
const security = (args: string[], env: Record<string, string | undefined>) => spawnSync(join(shims.dir, 'security'), args, { encoding: 'utf8', input: '', env: { ...env, PATH: `${shims.dir}:${bin}:/usr/bin:/bin` } });

const SERVICES = ['Claude Code-credentials', 'Claude Code', 'yuan', 'github', 'Claude'];
const args = (d: Draw) => ({
  argv: [d.pick(['find-generic-password', 'add-generic-password', 'delete-generic-password']), ...(d.bool() ? ['-a', 'me'] : []), ...(d.bool() ? ['-w'] : []), '-s', d.pick(SERVICES)],
  granted: d.bool(),
});

it.skipIf(platform.info.os === 'windows')('拦下的钥匙串访问：自己的登录告诉工人怎么申请且不记账，别的记一笔让他写进汇报', async () => {
  const log = join(dir, 'floor.log'); const seen = { apply: 0, report: 0, passed: 0 };
  await forAll(args, ({ argv, granted }) => {
    writeFileSync(log, '');
    const r = security(argv, { HOME: dir, YUAN_FLOOR_LOG: log, ...(granted && { YUAN_FLOOR_LOGIN: 'claude' }) });
    const own = (argv.at(-1) as string).startsWith('Claude Code');
    const hits = takeFloorLog(log);
    if (own && granted) { expect([r.status, r.stdout.trim(), hits.length]).toEqual([0, 'REAL', 0]); seen.passed++; return; }
    expect(r.status).not.toBe(0); expect(r.stdout).not.toContain('REAL');
    if (own) { expect(r.stderr).toContain('YUAN_ACCESS'); expect(hits).toEqual([]); seen.apply++; }
    else { expect(r.stderr).toContain('汇报'); expect(hits.map((h) => h.action)).toEqual(['credentials']); seen.report++; }
  }, { runs: 60 });
  expect(Math.min(seen.apply, seen.report, seen.passed)).toBeGreaterThan(5);
});

async function borrow(decision: 'approve' | 'reject', scope: 'once' | 'ticket') {
  const script = join(dir, `turns-${decision}-${scope}`);
  writeFileSync(script, JSON.stringify(`先做到这里\nYUAN_ACCESS: ${JSON.stringify({ can: 'login', app: 'claude', scope, why: '要开会话' })}`));
  const got: { status: number | null; login: string | undefined }[] = [];
  const f = fixture(`turns:${script}`, (input, adapter) => {
    // 工人这一轮里真的去读一次自己的登录和别的钥匙串条目。
    const env = input.env as Record<string, string>;
    const own = security(['find-generic-password', '-w', '-s', 'Claude Code-credentials'], env);
    security(['find-generic-password', '-w', '-s', 'github'], env);
    got.push({ status: own.status, login: env.YUAN_FLOOR_LOGIN });
    return adapter.start(input);
  });
  f.workers.sandbox = false;
  await f.execute('start_assignment');
  await waitFor(() => ['completed', 'failed'].includes(f.latest().status), 20000);
  const cards = listInbox(f.ledger);
  const card = present(cards.find((c) => c.approval?.action === 'task_grant'));
  const approvable = cards.map((c) => c.approvable);
  decideApproval(f.ledger, present(card.approval).id, decision, 'ses');
  await f.execute('send_steer'); await f.execute('resume');
  await waitFor(() => got.length === 2, 20000);
  return { decision, scope, approvable, got, denied: f.ledger.db.prepare("SELECT COUNT(*) FROM worker_events WHERE kind='permission_denied'").pluck().get() as number };
}

it.skipIf(platform.info.os === 'windows')('开放档动凭据出的每张卡都批得了，批了下一轮就读得到，拒了工人照旧接着做', async () => {
  const runs = [];
  for (const [decision, scope] of product(['approve', 'reject'] as const, ['once', 'ticket'] as const)) runs.push(await borrow(decision, scope));
  const n = everyOne(runs, ({ decision, approvable, got, denied }) => {
    expect(approvable).toEqual([true]);
    expect(denied).toBeGreaterThan(0);
    expect(got[0]?.login).toBeUndefined(); expect(got[0]?.status).not.toBe(0);
    expect(got[1]?.status === 0).toBe(decision === 'approve');
  });
  expect(n).toBe(4);
  expect(existsSync(join(bin, 'security'))).toBe(true);
}, 40_000);
