import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import type { Effect } from '@yuan/shared';
import { EffectDeferred, EffectDispatcher, EffectInterrupted, retryEffect } from '../../src/ledger/effects.ts';
import { reconcileLedger } from '../../src/ledger/reconcile.ts';
import { registerApprovalExecutor, ApprovalExpired, ApprovalNotSent } from '../../src/ledger/approval-executors.ts';
import { addApproval } from '../../src/ledger/inbox.ts';
import { decideApproval } from '../../src/ledger/approval-decide.ts';
import { executeApproval } from '../../src/workers/run/approvals.ts';
import type { RunnerState } from '../../src/workers/run/state.ts';
import { ensureWorktree, git } from '../../src/workers/worktree.ts';
import { fixture } from '../m3-fixture.ts';
import { present } from '../helpers.ts';
import { bare } from './ledger-inv2-rig.ts';
import { forAll } from './kit.ts';

const w = bare();
afterAll(() => w.close());

const OUTCOMES = ['ok', 'throw', 'throw', 'throw', 'defer', 'interrupt', 'crash'] as const;
type Outcome = (typeof OUTCOMES)[number];
/** 按剧本跑执行器直到队列空；crash 是执行中进程没了：这次永远不回来，重启对账后换一个派发器。 */
async function drive(script: Outcome[], execute: (outcome: Outcome) => Promise<unknown>, onFailed?: (e: Effect, reason: string) => void) {
  let now = Date.now(); let step = 0;
  for (let guard = 0; guard < 60; guard++) {
    const outcome = script[step] ?? 'ok';
    let ran = false; let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const dispatcher = new EffectDispatcher({ ledger: w.ledger, now: () => now, backoffMs: [0, 0, 0, 0], ...(onFailed && { onFailed }), execute: async () => {
      ran = true; entered(); step++;
      if (outcome === 'crash') return new Promise(() => {});
      return execute(outcome);
    } });
    const done = dispatcher.runOnce();
    const got = await Promise.race<boolean | 'crashed'>([done, started.then<boolean | 'crashed'>(() => (outcome === 'crash' ? 'crashed' : done))]);
    if (got === 'crashed') reconcileLedger({ ledger: w.ledger, notify: () => {} });
    else if (got === false && !ran) return;
    now += 60_000;
  }
  throw new Error('队列没跑空');
}
const throwAs = (outcome: Outcome) => {
  if (outcome === 'throw') throw new Error('外部失败');
  if (outcome === 'defer') throw new EffectDeferred('还没到时候');
  if (outcome === 'interrupt') throw new EffectInterrupted('core 在退');
  return 'ok';
};

test('外部动作算次数的失败至多五次，延后和退出不占次数，到顶必出一张卡', async () => {
  const hit = { failed: 0, done: 0, free: 0, crashed: 0 };
  let n = 0;
  await forAll((d) => d.list((x) => x.pick(OUTCOMES), 0, 14), async (script) => {
    w.run('DELETE FROM effects'); w.run('DELETE FROM inbox_items');
    w.tickets.effect(`e${n++}`, 'notify', { ticketId: '' });
    const seen: Outcome[] = [];
    await drive(script, async (o) => { seen.push(o); return throwAs(o); });
    const effect = w.all<Effect>('SELECT * FROM effects')[0] as Effect;
    // 独立记账：按剧本顺序数，抛错和崩溃各算一次，数到五或成功为止。
    let counted = 0; let want = 'done'; let free = 0;
    for (const o of [...script, 'ok' as Outcome]) {
      if (o === 'defer' || o === 'interrupt') { free++; continue; }
      // 第五次是崩溃时，下一次领取直接判失败。
      if (counted === 5) { want = 'failed'; break; }
      if (o === 'ok') break;
      if (++counted === 5 && o === 'throw') { want = 'failed'; break; }
    }
    expect(effect.status).toBe(want);
    expect(effect.attempts).toBeLessThanOrEqual(5);
    expect(w.all('SELECT 1 FROM inbox_items WHERE ref_id=?', effect.id)).toHaveLength(want === 'failed' ? 1 : 0);
    hit[want === 'failed' ? 'failed' : 'done']++; if (free) hit.free++; if (script.includes('crash')) hit.crashed++;
  }, { runs: 200 });
  for (const count of Object.values(hit)) expect(count).toBeGreaterThan(20);
});

// 执行器注册表是全局的：这个名字只给本文件用。
let calls = 0;
let next: 'ok' | 'throw' | 'notsent' | 'expired' | 'crash' = 'ok';
registerApprovalExecutor('prop_action', async () => {
  calls++;
  if (next === 'throw') throw new Error('执行器报错');
  if (next === 'notsent') throw new ApprovalNotSent('没发出去');
  if (next === 'expired') throw new ApprovalExpired('对象变了');
  if (next === 'crash') return new Promise<string>(() => {});
  return '做成了';
});

test('批过的动作执行器至多调一次，崩溃、重放、主人点重试都不重跑', async () => {
  const run = { options: { ledger: w.ledger, dataDir: w.dir, wakeEffects: () => {} }, tickets: w.tickets, update: () => {}, event: () => {} } as unknown as RunnerState;
  const hit = { once: 0, replayed: 0, retried: 0, crashed: 0, deferred: 0 };
  await forAll((d) => ({ first: d.pick(['ok', 'throw', 'notsent', 'expired', 'crash'] as const), waits: d.int(0, 2), after: d.list((x) => x.pick(['replay', 'reconcile', 'retry']), 1, 6) }), async ({ first, waits, after }) => {
    const ticket = w.plain();
    const round = present(w.tickets.latest(ticket.id)).id;
    w.run("UPDATE effects SET status='done'");
    w.run('UPDATE assignments SET status=? WHERE id=?', 'running', round);
    const approval = addApproval(w.ledger, ticket.id, 'worker_permission', { action: 'prop_action' });
    expect(decideApproval(w.ledger, approval, 'approve', 'board').ok).toBe(true);
    const effect = () => present(w.all<Effect>('SELECT * FROM effects WHERE op_id=?', `approval-exec:${approval}`)[0]);
    calls = 0; next = first;
    for (let i = 0; i < waits; i++) { await expect(executeApproval(run, effect())).rejects.toBeInstanceOf(EffectDeferred); hit.deferred++; }
    w.run("UPDATE assignments SET status='completed' WHERE id=?", round);
    const running = executeApproval(run, effect());
    if (first === 'crash') hit.crashed++; else await running;
    next = 'ok';
    for (const act of after) {
      if (act === 'reconcile') reconcileLedger({ ledger: w.ledger, notify: () => {}, confirmExit: () => true });
      if (act === 'retry') {
        w.run("UPDATE effects SET status='failed' WHERE id=?", effect().id);
        const card = `retry-${approval}-${hit.retried}`;
        w.run("INSERT OR IGNORE INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES(?,'alert',?,'x','open','t')", card, effect().id);
        if (retryEffect(w.ledger, card)) await executeApproval(run, effect());
        hit.retried++;
      }
      await executeApproval(run, effect()); hit.replayed++;
      expect(calls).toBe(1);
    }
    hit.once++;
  }, { runs: 80 });
  for (const count of Object.values(hit)) expect(count).toBeGreaterThan(10);
});

function stuck(options: { lock: boolean }) {
  const dir = join(w.dir, `locked-${options.lock}`);
  const ticket = w.plain('没仓库的票', dir);
  w.run('DELETE FROM effects'); w.run('DELETE FROM inbox_items');
  w.tickets.effect(`start:${ticket.id}`, 'start_assignment', { ticketId: ticket.id, assignmentId: present(w.tickets.latest(ticket.id)).id });
  w.run('UPDATE effects SET attempts=4');
  if (options.lock) { mkdirSync(join(dir, 'locked'), { recursive: true }); chmodSync(join(dir, 'locked'), 0o000); }
  return { ticket, unlock: () => { if (existsSync(join(dir, 'locked'))) chmodSync(join(dir, 'locked'), 0o755); } };
}

test('任务目录里有读不了的子目录，开工失败五次后这条动作仍落下结果、不停在进行中', async () => {
  const f = fixture();
  const s = stuck({ lock: true });
  try {
    // 真的收尾代码，只把账本换成这份没仓库的现场。
    const { effectFailed } = await import('../../src/workers/run/effects.ts');
    const run = { options: { ...(f.runner as unknown as { run: RunnerState }).run.options, ledger: w.ledger, dataDir: w.dir, config: undefined }, tickets: w.tickets, update: () => {}, note: () => {}, event: (id: string, kind: string, payload: unknown) => w.tickets.event(id, kind, payload), verifying: new Map() } as unknown as RunnerState;
    const dispatcher = new EffectDispatcher({ ledger: w.ledger, execute: async () => { throw new Error('工人起不来'); }, onFailed: (e, reason) => effectFailed(run, e, reason) });
    const outcome = await dispatcher.runOnce().then(() => 'ok', (error: NodeJS.ErrnoException) => error.code ?? error.message);
    expect({ outcome, status: w.all('SELECT status FROM effects'), cards: w.all('SELECT 1 FROM inbox_items').length }).toEqual({ outcome: 'ok', status: [{ status: 'failed' }], cards: 1 });
  } finally { s.unlock(); rmSync(join(w.dir, 'locked-true'), { recursive: true, force: true }); }
});

test('目录都读得了时，同样的开工失败正常落账出卡', async () => {
  const f = fixture();
  stuck({ lock: false });
  const { effectFailed } = await import('../../src/workers/run/effects.ts');
  const run = { options: { ...(f.runner as unknown as { run: RunnerState }).run.options, ledger: w.ledger, dataDir: w.dir, config: undefined }, tickets: w.tickets, update: () => {}, note: () => {}, event: (id: string, kind: string, payload: unknown) => w.tickets.event(id, kind, payload), verifying: new Map() } as unknown as RunnerState;
  const dispatcher = new EffectDispatcher({ ledger: w.ledger, execute: async () => { throw new Error('工人起不来'); }, onFailed: (e, reason) => effectFailed(run, e, reason) });
  await dispatcher.runOnce();
  expect(w.all('SELECT status FROM effects')).toEqual([{ status: 'failed' }]);
  expect(w.all('SELECT 1 FROM inbox_items')).toHaveLength(1);
});

test('工作区目录被清掉以后，同一张票再开工能把原分支接回来', () => {
  const f = fixture();
  const first = ensureWorktree(f.d, f.ticket.id, 'task', f.repo);
  // git 那边的登记销没销掉都要接得回来。
  for (const prune of [true, false]) {
    rmSync(first.cwd, { recursive: true, force: true });
    if (prune) git(f.repo, ['worktree', 'prune']);
    expect(ensureWorktree(f.d, f.ticket.id, 'task', f.repo, { baseline: first.baseline, branch: first.branch })).toEqual(first);
  }
});
