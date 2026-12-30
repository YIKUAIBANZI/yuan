import { afterAll, expect, test } from 'vitest';
import type { Steer } from '@yuan/shared';
import { requestSteer, steerNext, workerSteerText } from '../../src/ledger/steers.ts';
import { Tickets } from '../../src/ledger/tickets.ts';
import { sendSteer } from '../../src/workers/run/steer.ts';
import type { RunnerState } from '../../src/workers/run/state.ts';
import { yuanFixture } from '../agent-helpers.ts';
import { testWorkers } from '../helpers.ts';
import { bare } from './ledger-inv2-rig.ts';
import { forAll, product } from './kit.ts';

const b = bare();
afterAll(() => { b.close(); });

const TICKET = ['open', 'running', 'waiting_user', 'ended'] as const;
const ASG = ['queued', 'starting', 'running', 'stop_requested', 'completed', 'failed', 'stopped', 'unknown'] as const;
const OUTCOME = ['done', 'end', 'failed', 'cancelled'] as const;

test('点名补一句：只有做完且分支还在的票能重开，回给元的下一步和转交时实际发生的一致', async () => {
  const t = b.plain();
  const asg = (b.tickets.latest(t.id) as { id: string; session_id: string });
  const seen = { refused: 0, reopened: 0, folded: 0, stuck: 0, interrupt: 0, resume: 0, dropped: 0 };
  const cases = [...product(TICKET, ASG, OUTCOME, [false, true], [false, true], [false, true])].filter(([ticket, status, outcome]) =>
    ticket === 'ended' ? ['completed', 'failed', 'stopped'].includes(status) : outcome === 'done');
  let n = 0;
  for (const [ticket, status, outcome, discarded, external, live] of cases) {
    const label = JSON.stringify([ticket, status, outcome, discarded, external, live]);
    b.ledger.db.exec('SAVEPOINT c');
    try {
      b.run('UPDATE assignments SET status=? WHERE id=?', status, asg.id);
      if (external) b.run("UPDATE sessions SET external_id='ext' WHERE id=?", asg.session_id);
      // 排着的一轮手里总有一条待发的开工或续跑。
      if (status !== 'queued') b.run("UPDATE effects SET status='done'");
      b.run('UPDATE tickets SET status=?,outcome=?,branch_discarded_at=? WHERE id=?', ticket, ticket === 'ended' ? outcome : null, discarded ? 'x' : null, t.id);
      const allowed = ticket !== 'ended' || (outcome === 'done' && !discarded && status !== 'stop_requested');
      let steer: Steer;
      try { steer = requestSteer(b.ledger, { ticketId: t.id, source: 'router', text: '接着做', op: `op${++n}`, reopen: true }); }
      catch (error) {
        expect(allowed, label).toBe(false); expect(error).toMatchObject({ status: 409 });
        expect(b.tickets.get(t.id)?.status, label).toBe('ended'); seen.refused++; continue;
      }
      expect(allowed, label).toBe(true);
      if (ticket === 'ended') { seen.reopened++; expect(b.tickets.get(t.id), label).toMatchObject({ status: 'open', outcome: null }); }
      const next = steerNext(b.ledger, steer, ticket === 'ended');
      if (status === 'stop_requested') { expect([steer.status, next], label).toEqual(['dropped', undefined]); seen.dropped++; continue; }
      expect(next, label).toBeTruthy();
      let cancelled = false;
      const handle = { cancel: async () => { cancelled = true; }, kill: async () => {}, result: Promise.resolve({ stopReason: 'cancelled' }) };
      const run = { options: { ledger: b.ledger, confirmExit: () => true, wakeEffects: () => {} }, tickets: new Tickets(b.ledger), verifying: new Map(), finishing: new Map(),
        active: new Map(live && ['running', 'starting'].includes(status) ? [[asg.id, handle]] : []), update: () => {}, closing: false } as unknown as RunnerState;
      await sendSteer(run, t.id);
      const after = b.all<{ status: string; assignment_id: string }>('SELECT status,assignment_id FROM steers WHERE id=?', steer.id)[0] as { status: string; assignment_id: string };
      const rounds = b.all<{ id: string; session_id: string; status: string }>('SELECT id,session_id,status FROM assignments WHERE ticket_id=? ORDER BY rowid', t.id);
      const resumed = rounds.length === 2;
      // 四种话各对应一种做法；重开那一句单独查。
      if (ticket === 'ended') expect(next, label).toContain('重新打开');
      const failed = after.status === 'failed';
      if (failed) { seen.stuck++; expect(external, label).toBe(false); if (ticket !== 'ended') expect(next, label).toContain('转不过去'); continue; }
      expect(next, label).not.toContain('转不过去');
      if (status === 'queued') {
        seen.folded++; expect(rounds, label).toHaveLength(1); expect(after.assignment_id, label).toBe(asg.id);
        if (ticket !== 'ended') expect(next, label).toContain(external ? '马上续跑' : '还没开工');
        continue;
      }
      expect(resumed, label).toBe(true);
      expect([rounds[1]?.session_id, rounds[1]?.status, after.assignment_id], label).toEqual([asg.session_id, 'queued', rounds[1]?.id]);
      if (ticket === 'ended') continue;
      if (status === 'running' || status === 'starting') { expect(next, label).toContain('打断'); if (cancelled) seen.interrupt++; }
      else { expect(next, label).toContain('没有工人在跑'); seen.resume++; }
    } finally { b.ledger.db.exec('ROLLBACK TO c'); b.ledger.db.exec('RELEASE c'); }
  }
  expect(cases).toHaveLength(3 * 8 * 8 + 3 * 4 * 8);
  for (const count of Object.values(seen)) expect(count).toBeGreaterThan(3);
});

const PIECES = ['改名', '成', 'add', ' ', '\n', '，不要动测试', '元的理解', '"', '%', 'push'] as const;
test('元转述的补一句发给工人时带着原话全文，两句一样不重复', async () => {
  let differs = 0; let same = 0; let card = 0;
  await forAll((d) => {
    const original = `原${d.text(PIECES, 8)}`;
    return { original, retold: d.bool() ? original : `转${d.text(PIECES, 8)}`, source: d.pick(['router', 'router', 'card'] as const) };
  }, ({ original, retold, source }) => b.scratch(() => {
    const t = b.plain();
    const sent = workerSteerText(requestSteer(b.ledger, { ticketId: t.id, source, text: original, routerText: retold, op: 'o' }));
    expect(sent).toContain(original);
    if (source === 'card' || retold === original) { expect(sent).toBe(original); if (source === 'card') card++; else same++; }
    else { expect(sent).toContain(retold); expect(sent.indexOf(original)).toBeLessThan(sent.lastIndexOf(retold)); differs++; }
  }), { runs: 100 });
  for (const n of [differs, same, card]) expect(n).toBeGreaterThan(10);
});

test('同一批来了几句话，转给工人的原话是最后那句', async () => {
  const f = yuanFixture({ workers: testWorkers({ fake: { adapter: 'claude-agent-acp', executable: process.execPath } }) });
  const tickets = new Tickets(f.ledger);
  tickets.dispatch('d', { title: 'x', goal: 'g', repo: null, taskDir: f.dataDir, worker: 'fake', threadId: 'thr-main', nodeId: 'mac' });
  let multi = 0; let n = 0;
  await forAll((d) => ({ said: d.list((x) => x.pick(['改名', '加测试', '别动配置', '换个说法']), 1, 4), echo: d.bool() }), async ({ said, echo }) => {
    const originals = said.map((s) => `${s}（第${++n}句）`);
    const last = originals.at(-1) as string;
    for (const text of originals) f.ledger.recordUser(f.writer.user(text));
    f.fake.plan.push({ toolCalls: [{ name: 'steer_task', arguments: { text: echo ? last : '元换了个说法' } }] }, { text: '记下了' });
    f.yuan.kick(); await f.yuan.settled();
    const steer = f.ledger.db.prepare('SELECT * FROM steers ORDER BY rowid DESC LIMIT 1').get() as Steer;
    const sent = workerSteerText(steer);
    expect(steer.text).toBe(last);
    expect(sent).toContain(last);
    for (const earlier of originals.slice(0, -1)) expect(sent).not.toContain(earlier);
    if (originals.length > 1) multi++;
  }, { runs: 6 });
  expect(multi).toBeGreaterThan(2);
});
