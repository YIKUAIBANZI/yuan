import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { expect, test } from 'vitest';
import { forgetWorkerSessions } from '../../src/memory/worker-sessions.ts';
import { agentSessionFile } from '../../src/workers/agent-sessions.ts';
import { discardTarget } from '../../src/ledger/task-files.ts';
import { isPaused, isPausing } from '../../src/ledger/pause.ts';
import { addApproval } from '../../src/ledger/inbox.ts';
import { decideApproval } from '../../src/ledger/approval-decide.ts';
import { clearApprovalExecutors, registerApprovalExecutor } from '../../src/ledger/approval-executors.ts';
import { EXTERNAL_TOOL_ACTION } from '../../src/workers/worker-tools.ts';
import { takeOver } from '../../src/workers/takeover.ts';
import { actionLabel } from '@yuan/shared';
import { EffectDeferred } from '../../src/ledger/effects.ts';
import { judgeStep } from '../../src/agent/plans.ts';
import { stageReports } from '../../src/ledger/reports.ts';
import { reconcileLedger } from '../../src/ledger/reconcile.ts';
import { requestSteer } from '../../src/ledger/steers.ts';
import { present, waitFor } from '../helpers.ts';
import { SLOW } from '../slow.ts';
import { rig, stranded } from './ledger-rig.ts';
import { everyOne, forAll, product } from './kit.ts';

const BAD_ENDED_AT = "SELECT id,status,ended_at FROM assignments WHERE (ended_at IS NULL) = (status IN ('completed','failed','stopped','unknown'))";
/** 模拟忘记：起过工人的那个会话，会话号清空。 */
const forget = (r: ReturnType<typeof rig>) => {
  r.f.ledger.db.prepare('UPDATE assignments SET started_at=COALESCE(started_at,?) WHERE id=?').run(new Date().toISOString(), r.f.latest().id);
  r.f.ledger.db.prepare('UPDATE sessions SET external_id=NULL WHERE id=?').run(r.f.latest().session_id);
};

test('没结束的工人票总有东西推着它走，停得掉', async () => {
  const r = rig();
  await r.startWorker();
  r.rounds[0]?.end();
  await waitFor(() => r.ticket().status === 'ended');
  r.f.tickets.setState(r.id, 'ended', 'done');
  const external = present(r.f.tickets.session(r.f.latest().session_id).external_id);
  const file = agentSessionFile(r.f.d, external);
  mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, '{}');
  forgetWorkerSessions(r.f.ledger.db, r.f.d, ['词'], new Set([r.id]), new Set(), undefined, () => {});
  expect(r.f.tickets.session(r.f.latest().session_id).external_id).toBeNull();
  requestSteer(r.f.ledger, { ticketId: r.id, source: 'router', text: '再改一下', op: 'reopen', reopen: true });
  await r.f.execute('send_steer');
  r.f.tickets.cancel('stop', r.id);
  expect({ ticket: r.ticket().status, round: r.f.latest().status, stranded: stranded(r) }).toEqual({ ticket: 'ended', round: 'completed', stranded: false });
});

test('补话撞上工人自己收工再按停止，票能停下来', async () => {
  const r = rig();
  await r.startWorker();
  await r.steer('补一句');
  r.rounds[0]?.end();
  await r.settled('completed');
  r.f.tickets.cancel('stop', r.id);
  await r.f.execute('send_steer');
  expect({ ticket: r.ticket().status, stranded: stranded(r) }).toEqual({ ticket: 'ended', stranded: false });
});

test('补话打断超时以后，票仍有主人看得见的结局', async () => {
  const r = rig({ confirmsCancel: false });
  await r.startWorker();
  await r.steer('换个做法');
  await r.f.execute('send_steer');
  expect(r.f.latest().status).toBe('completed');
  reconcileLedger({ ledger: r.f.ledger, notify: () => {}, confirmExit: () => true });
  r.f.tickets.cancel('stop', r.id);
  expect({ ticket: r.ticket().status, stranded: stranded(r) }).toEqual({ ticket: 'ended', stranded: false });
});

test('断线续跑做完的票最近一轮不是未知，分支丢得掉', async () => {
  const r = rig();
  await r.startWorker();
  r.rounds[0]?.fail(new Error('连接断了'));
  await waitFor(() => r.pending('resume'));
  await r.f.execute('resume');
  await waitFor(() => r.rounds.length === 2 && r.f.latest().status === 'running');
  r.rounds[1]?.end();
  await waitFor(() => r.ticket().status === 'ended');
  let refused = '';
  try { discardTarget(r.f.tickets, r.f.d, r.id); } catch (error) { refused = (error as Error).message; }
  expect({ latest: r.f.latest().status, refused }).toEqual({ latest: 'completed', refused: '' });
});

test('主人怎么穿插补话、停、暂停、收工、断线、忘记、重启，票都不会没人管；停得掉；没等着转交的补话丢在半空', async () => {
  const ops = ['say', 'steer', 'deliver', 'run', 'run', 'end', 'refusal', 'drop', 'stop', 'pause', 'reopen', 'forget', 'forgetThenReopen', 'restart', 'restartUnsure'] as const;
  let n = 0;
  const seen = { timedOut: 0, forgottenReopen: 0, restarted: 0, reopened: 0 };
  await forAll((d) => ({ obeys: d.bool(), finished: d.bool(), steps: d.list(() => d.pick(ops), 1, 8) }), async ({ obeys, finished, steps }) => {
    const r = rig({ confirmsCancel: obeys, cancelGraceMs: 20 });
    const ended = () => r.ticket().status === 'ended';
    const quiet = async () => { const a = r.f.latest().id; await waitFor(() => r.f.runner.settling(a) !== 'verifying', 3000); };
    const execute = async (kinds: string[]) => {
      const e = r.f.effects().find((x) => x.status === 'pending' && kinds.includes(x.kind));
      if (!e) return false;
      try { await r.f.runner.execute(e); } catch (error) { if (!(error instanceof EffectDeferred)) throw error; return false; }
      r.f.ledger.db.prepare("UPDATE effects SET status='done' WHERE id=?").run(e.id);
      return true;
    };
    let said = 0;
    const steer = (reopen: boolean) => {
      try { requestSteer(r.f.ledger, { ticketId: r.id, source: 'router', text: `话${said}`, op: `s${n}:${said++}`, ...(reopen && { reopen }) }); }
      catch (error) { if ((error as Error).name === 'Error' && !/任务已结束/.test((error as Error).message)) throw error; }
    };
    n++;
    await r.startWorker();
    // 一半的例子从做完的票起步，重开、忘记才走得到。
    if (finished) { r.rounds[0]?.end(); await waitFor(() => ended(), 3000); }
    for (const [i, op] of steps.entries()) {
      const before = r.f.latest();
      const round = r.rounds.at(-1);
      if (op === 'say' || op === 'steer') { if (!ended()) steer(false); }
      if (op === 'say' || op === 'deliver') {
        if (await execute(['send_steer']) && !obeys && r.f.latest().cancel_kind === 'steer' && r.f.latest().status === 'completed' && r.ticket().status === 'waiting_user') seen.timedOut++;
      }
      if (op === 'run') await execute(['start_assignment', 'resume', 'send_cancel']);
      if (op === 'end') round?.end();
      if (op === 'refusal') round?.end('refusal');
      if (op === 'drop') round?.fail(new Error('连接断了'));
      if (op === 'stop' && !ended()) r.f.tickets.cancel(`stop${n}:${i}`, r.id);
      if (op === 'pause') r.f.tickets.pause(`pause${n}:${i}`, r.id);
      if ((op === 'forget' || op === 'forgetThenReopen') && ended()) forget(r);
      if ((op === 'reopen' || op === 'forgetThenReopen') && ended()) {
        if (r.ticket().outcome === 'end') r.f.tickets.setState(r.id, 'ended', 'done');
        const gone = r.f.tickets.session(r.f.latest().session_id).external_id === null;
        const outcome = r.ticket().outcome;
        steer(true);
        if (gone && outcome === 'done') { seen.forgottenReopen++; expect({ status: r.ticket().status, outcome: r.ticket().outcome }).toEqual({ status: 'ended', outcome: 'done' }); }
        else if (!ended()) seen.reopened++;
      }
      if (op === 'restart' || op === 'restartUnsure') {
        await r.f.restart(); seen.restarted++;
        reconcileLedger({ ledger: r.f.ledger, notify: r.f.runner.report, confirmExit: () => op === 'restart' });
      }
      if (op === 'end' || op === 'refusal' || op === 'drop') await waitFor(() => r.f.runner.settling(before.id) === null, 3000);
      await quiet();
      const at = steps.slice(0, i + 1).join(' → ');
      expect(stranded(r), at).toBe(false);
      expect(r.rows(BAD_ENDED_AT), at).toEqual([]);
      // 记下了还没转的话，总得有东西会带上它：待跑的动作，或等主人点继续。
      const waiting = r.rows("SELECT id FROM steers WHERE ticket_id=? AND status IN ('recorded','cancelling')", r.id).length;
      const carried = r.f.effects().some((e) => e.status === 'pending' && ['start_assignment', 'resume', 'send_steer'].includes(e.kind)) || isPaused(r.ticket(), r.f.latest()) || isPausing(r.f.latest());
      expect(waiting === 0 || carried, at).toBe(true);
    }
    // 最后按停止：没结束的一定收得掉。
    if (!ended()) { r.f.tickets.cancel(`final${n}`, r.id); await quiet(); while (await execute(['send_cancel'])) await quiet(); }
    expect(r.ticket().status, `${steps.join(' → ')} → 停止`).toBe('ended');
  }, { runs: 40, seed: 11 });
  expect(Object.entries(seen).filter(([, count]) => count === 0)).toEqual([]);
}, 120_000 * SLOW);

test('停止只收没结束的票：结束了的结局不改，工人还在的先请求停下', () => {
  const r = rig(); const db = r.f.ledger.db; const a = r.f.latest().id;
  const rounds = ['queued', 'starting', 'running', 'completed', 'stopped', 'failed', 'unknown'] as const;
  const n = everyOne(product(['open', 'running', 'waiting_user', 'ended'] as const, rounds), ([ticket, round]) => {
    db.exec('SAVEPOINT one');
    db.prepare('UPDATE tickets SET status=?,outcome=? WHERE id=?').run(ticket, ticket === 'ended' ? 'done' : null, r.id);
    db.prepare('UPDATE assignments SET status=? WHERE id=?').run(round, a);
    r.f.tickets.cancel('stop', r.id);
    const over = ['completed', 'stopped', 'failed'].includes(round);
    const got = [r.ticket().status, r.ticket().outcome, r.f.latest().status];
    if (over) expect(got).toEqual(['ended', ticket === 'ended' ? 'done' : 'cancelled', round]);
    else expect(got).toEqual([ticket, ticket === 'ended' ? 'done' : null, 'stop_requested']);
    db.exec('ROLLBACK TO one'); db.exec('RELEASE one');
  });
  expect(n).toBe(28);
});

test('会话被忘掉的做完任务：再叫它接着做，验收和结局原样，写明要重新派单', async () => {
  const r = rig();
  await r.startWorker();
  r.rounds[0]?.end();
  await waitFor(() => r.ticket().status === 'ended');
  r.f.tickets.setState(r.id, 'ended', 'done');
  r.f.ledger.db.prepare("UPDATE tickets SET accepted_at='2026-01-01' WHERE id=?").run(r.id);
  forget(r);
  const steer = requestSteer(r.f.ledger, { ticketId: r.id, source: 'router', text: '再改一下', op: 'again', reopen: true });
  await r.f.execute('send_steer');
  expect(steer.wording).toContain('要接着做得新开一单接它');
  expect(r.ticket()).toMatchObject({ status: 'ended', outcome: 'done', accepted_at: '2026-01-01' });
  expect(r.rounds).toHaveLength(1);
});

test('清单判重做：会话在的原票接着改，被忘掉的另派一张', async () => {
  for (const gone of [false, true]) {
    const r = rig();
    await r.startWorker();
    r.rounds[0]?.end();
    await waitFor(() => r.ticket().status === 'ended');
    r.f.tickets.setState(r.id, 'ended', 'done');
    if (gone) forget(r);
    r.f.ledger.db.prepare("INSERT INTO plans(id,title,thread_id,turn_id,src_event_ids,status,rev,created_at,updated_at) VALUES('p','清单','thr-main','turn','[]','active',1,'2026-12-13','2026-12-13')").run();
    r.f.ledger.db.prepare("INSERT INTO plan_steps(id,plan_id,key,position,title,expect,spec,after,status,ticket_id,updated_at) VALUES('s','p','k',0,'步','要','{}','[]','judging',?,'2026-12-13')").run(r.id);
    const deps = { tickets: r.f.tickets, prepare: () => ({ ok: true, input: { title: '重做', goal: 'g', repo: null, worker: 'fake', threadId: 'thr-main', nodeId: 'mac' } }) };
    expect(judgeStep(r.f.ledger, 'judge', { planId: 'p', key: 'k', verdict: 'redo', note: '改一下' }, deps as never).ok).toBe(true);
    const step = r.rows<{ ticket_id: string; status: string }>('SELECT ticket_id,status FROM plan_steps')[0];
    expect({ status: step?.status, same: step?.ticket_id === r.id, old: r.ticket().status }).toEqual({ status: 'running', same: !gone, old: gone ? 'ended' : 'open' });
  }
});

test('没等到工人停下时汇报说清楚；再说一句接回原会话；那几秒里按了停止或暂停的照停止暂停办', async () => {
  for (const act of ['nothing', 'refusal', 'stop', 'pause'] as const) {
    const r = rig({ confirmsCancel: false, cancelGraceMs: 80 });
    await r.startWorker();
    await r.steer('换个做法');
    const sending = r.f.execute('send_steer');
    await new Promise((done) => setTimeout(done, 20));
    if (act === 'refusal') r.rounds[0]?.end('refusal');
    if (act === 'stop') r.f.tickets.cancel('stop', r.id);
    if (act === 'pause') r.f.tickets.pause('pause', r.id);
    await sending;
    if (act === 'stop' || act === 'pause') {
      await r.f.execute('send_cancel');
      if (act === 'stop') expect(r.ticket()).toMatchObject({ status: 'ended', outcome: 'cancelled' });
      else expect(isPaused(r.ticket(), r.f.latest())).toBe(true);
      continue;
    }
    expect(r.ticket().status, act).toBe('waiting_user');
    stageReports(r.f.ledger, Date.now());
    expect(r.rows<{ text: string }>('SELECT text FROM report_batches').map((b) => b.text).join(), act).toContain('补充没转到');
    await r.steer('那就这样做');
    await r.f.execute('send_steer');
    await r.f.execute('resume');
    await waitFor(() => r.ticket().status === 'running');
    expect(r.rounds[1]?.input, act).toMatchObject({ externalId: 'ext-0', prompt: expect.stringContaining('那就这样做') as string });
  }
});

test('补话打断超时、工人杀得掉：汇报说清补充没转到；待批的动作批了就执行一次，也换得了工人；重启前后一样', async () => {
  let cases = 0;
  for (const [restart, then] of product([false, true], ['批外部工具', '批推送', '换人'])) {
    const at = `${then}${restart ? '（重启后）' : ''}`;
    const action = then === '批推送' ? 'push' : EXTERNAL_TOOL_ACTION;
    const aborted: (boolean | undefined)[] = [];
    clearApprovalExecutors();
    registerApprovalExecutor(action, async (input) => { aborted.push(input.signal?.aborted); return '做了'; });
    const r = rig({ confirmsCancel: false });
    await r.startWorker();
    const card = then === '换人' ? undefined : addApproval(r.f.ledger, r.id, 'worker_permission', { assignment_id: r.f.latest().id, action, tool: 't', text: 'x' });
    await r.steer('改成蓝色');
    await r.f.execute('send_steer');
    if (restart) { await r.f.restart(); reconcileLedger({ ledger: r.f.ledger, notify: r.f.runner.report, confirmExit: () => true }); }
    stageReports(r.f.ledger, Date.now());
    const said = r.rows<{ text: string }>('SELECT text FROM report_batches').map((b) => b.text).join();
    expect(said, at).toContain('补充没转到');
    if (card) {
      expect(said, at).toContain(actionLabel(action));
      expect(decideApproval(r.f.ledger, card, 'approve', 's').ok, at).toBe(true);
      await r.f.execute('execute_approval');
      expect(aborted, at).toEqual([false]);
      if (then === '批推送') expect(r.ticket(), at).toMatchObject({ status: 'waiting_user', outcome: null });
      else {
        await r.f.execute('send_steer');
        await r.f.execute('resume');
        await waitFor(() => r.ticket().status === 'running');
        expect(r.rounds.at(-1)?.input, at).toMatchObject({ externalId: 'ext-0', prompt: expect.stringContaining('主人批准了') as string });
      }
    } else {
      expect(r.f.tickets.view(r.id)?.controls, at).toContain('switch');
      expect(takeOver({ ledger: r.f.ledger, prepare: () => { throw new Error('原票换人，不另派'); } }, r.id, 'second'), at).toMatchObject({ ok: true, ticket_id: r.id, worker: 'second' });
    }
    cases++;
  }
  clearApprovalExecutors();
  expect(cases).toBe(6);
});

test('补话打断超时、进程又杀不掉：票交给主人；确认旧工人退出前不换人也不执行批过的动作，确认后补一句接回原会话', async () => {
  let ran = 0;
  clearApprovalExecutors();
  registerApprovalExecutor(EXTERNAL_TOOL_ACTION, async () => { ran++; return '做了'; });
  const r = rig({ confirmsCancel: false });
  await r.startWorker();
  const card = addApproval(r.f.ledger, r.id, 'worker_permission', { assignment_id: r.f.latest().id, action: EXTERNAL_TOOL_ACTION, tool: 't', text: 'x' });
  r.unkillable(true);
  await r.steer('改成蓝色');
  await expect(r.f.execute('send_steer')).rejects.toThrow('进程组还在');
  await r.f.execute('send_steer');
  expect({ ticket: r.ticket().status, round: r.f.latest().status }).toEqual({ ticket: 'waiting_user', round: 'unknown' });
  expect(r.rows(BAD_ENDED_AT)).toEqual([]);
  stageReports(r.f.ledger, Date.now());
  expect(r.rows<{ text: string }>('SELECT text FROM report_batches').map((b) => b.text).join()).toContain('补充没转到');
  expect(takeOver({ ledger: r.f.ledger, prepare: () => { throw new Error('不该派'); } }, r.id, 'second').ok).toBe(false);
  expect(decideApproval(r.f.ledger, card, 'approve', 's').ok).toBe(true);
  await expect(r.f.execute('execute_approval')).rejects.toThrow(EffectDeferred);
  expect(ran).toBe(0);
  r.unkillable(false);
  await r.steer('那就这样做');
  await r.f.execute('send_steer');
  await r.f.execute('resume');
  await waitFor(() => r.ticket().status === 'running');
  expect(r.rounds[1]?.input).toMatchObject({ externalId: 'ext-0', prompt: expect.stringContaining('那就这样做') as string });
  clearApprovalExecutors();
});

test('丢分支只挡工人可能还在动的：早被接替的断线轮次不挡，最新一轮结果未知照挡', async () => {
  const r = rig();
  await r.startWorker();
  r.rounds[0]?.fail(new Error('连接断了'));
  await waitFor(() => r.pending('resume'));
  await r.f.execute('resume');
  await waitFor(() => r.rounds.length === 2 && r.f.latest().status === 'running');
  expect(() => discardTarget(r.f.tickets, r.f.d, r.id)).toThrow();
  r.rounds[1]?.end();
  await waitFor(() => r.ticket().status === 'ended');
  const ids = r.rows<{ id: string }>('SELECT id FROM assignments ORDER BY rowid').map((a) => a.id);
  const statuses = ['queued', 'starting', 'running', 'stop_requested', 'unknown', 'completed', 'failed', 'stopped'] as const;
  const set = r.f.ledger.db.prepare('UPDATE assignments SET status=? WHERE id=?');
  const n = everyOne(product(statuses, statuses), ([older, latest]) => {
    set.run(older, ids[0]); set.run(latest, ids[1]);
    const moving = ['queued', 'starting', 'running', 'stop_requested'];
    let refused = false;
    try { discardTarget(r.f.tickets, r.f.d, r.id); } catch { refused = true; }
    expect(refused).toBe(moving.includes(older) || moving.includes(latest) || latest === 'unknown');
  });
  expect(n).toBe(64);
});
