import { afterAll, expect, test, vi } from 'vitest';
import type { Delegation, Effect } from '@yuan/shared';
import { requestSteer } from '../../src/ledger/steers.ts';
import { addApproval } from '../../src/ledger/inbox.ts';
import { decideApproval } from '../../src/ledger/approval-decide.ts';
import { registerApprovalExecutor } from '../../src/ledger/approval-executors.ts';
import { grantDetail } from '../../src/ledger/task-grants.ts';
import { delegationCount, overturnDelegation, stageDelegation } from '../../src/ledger/delegations.ts';
import { DelegationResponder } from '../../src/agent/delegate.ts';
import { testConfig, present } from '../helpers.ts';
import { bare } from './ledger-inv2-rig.ts';
import { forAll } from './kit.ts';

// 代答的模型换成手里捏着的：什么时候答由测试决定。
const asks: ((value: unknown) => void)[] = [];
vi.mock('../../src/memory/llm.ts', async (original) => ({ ...await original<object>(), askJSON: (o: { parse: (v: unknown) => unknown }) => new Promise((resolve) => { asks.push((v) => resolve(o.parse(v))); }) }));

const w = bare();
afterAll(() => w.close());

// 批得了的动作要有执行器；注册表是全局的，名字只给本文件用。
registerApprovalExecutor('prop_atomic', async () => 'ok');

const dump = () => w.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT LIKE '%_fts%' ORDER BY name")
  .map(({ name }) => [name, w.all(`SELECT * FROM "${name}"`)]);

test('派工、补话、停止、暂停、批和拒：任何一张表写不进去时整笔不留痕', () => {
  const tables = ['tickets', 'assignments', 'sessions', 'effects', 'steers', 'inbox_items', 'approvals', 'inbound', 'threads', 'subscriptions', 'report_facts', 'task_grants', 'board_audit', 'feedback'];
  const make = (status: string) => { const t = w.plain(); w.run('UPDATE assignments SET status=? WHERE ticket_id=?', status, t.id); return t.id; };
  const running = () => { const id = make('running'); w.run("UPDATE tickets SET status='running' WHERE id=?", id); return id; };
  const card = (action: string, detail: unknown) => { const id = running(); return addApproval(w.ledger, id, action, detail); };
  let n = 0;
  const entries: Record<string, () => () => void> = {
    派工: () => () => { w.plain(); },
    补话: () => { const id = running(); return () => { requestSteer(w.ledger, { ticketId: id, source: 'card', text: 'x', op: `s${n++}` }); }; },
    重开: () => { const id = make('completed'); w.run("UPDATE tickets SET status='ended',outcome='done' WHERE id=?", id); return () => { requestSteer(w.ledger, { ticketId: id, source: 'router', text: 'x', op: `s${n++}`, reopen: true }); }; },
    停止在跑的: () => { const id = running(); addApproval(w.ledger, id, 'worker_permission', { action: 'push' }); return () => { w.tickets.cancel(`c${n++}`, id); }; },
    停止等着的: () => { const id = make('completed'); w.run("UPDATE tickets SET status='waiting_user' WHERE id=?", id); return () => { w.tickets.cancel(`c${n++}`, id); }; },
    暂停: () => { const id = running(); addApproval(w.ledger, id, 'worker_permission', { action: 'push' }); requestSteer(w.ledger, { ticketId: id, source: 'card', text: 'x', op: `s${n++}` }); return () => { w.tickets.pause(`p${n++}`, id); }; },
    批动作: () => { const a = card('worker_permission', { action: 'prop_atomic' }); return () => { decideApproval(w.ledger, a, 'approve', 'board'); }; },
    批授权: () => { const a = card('task_grant', grantDetail('a', { grant: { can: 'read', path: '/tmp/x' }, scope: 'once', why: 'w' })); return () => { decideApproval(w.ledger, a, 'approve', 'board'); }; },
    拒权限: () => { const a = card('worker_permission', { action: 'push' }); return () => { decideApproval(w.ledger, a, 'reject', 'board'); }; },
  };
  const hit: Record<string, number> = {};
  for (const [name, prepare] of Object.entries(entries)) for (const table of tables) for (const verb of ['INSERT', 'UPDATE']) w.scratch(() => {
    const act = prepare();
    w.ledger.db.exec(`CREATE TEMP TRIGGER boom BEFORE ${verb} ON ${table} BEGIN SELECT RAISE(ABORT,'写不进去'); END`);
    const before = dump();
    let threw = false;
    try { act(); } catch (error) { expect((error as Error).message).toBe('写不进去'); threw = true; }
    if (!threw) return;
    hit[name] = (hit[name] ?? 0) + 1;
    expect(dump(), `${name}：${verb} ${table}`).toEqual(before);
  });
  expect(Object.keys(hit).sort()).toEqual(Object.keys(entries).sort());
  for (const count of Object.values(hit)) expect(count).toBeGreaterThanOrEqual(2);
});

test('代答每票至多两次，等模型时情况变了的答复不送给工人', async () => {
  const config = testConfig(w.dir, 'http://127.0.0.1:1');
  const responder = new DelegationResponder({ ledger: w.ledger, dataDir: w.dir, config, env: {}, updated: () => {}, wakeRouter: () => {}, wakeEffects: () => {} });
  const hit = { answered: 0, stale: 0, capped: 0, overturned: 0 };
  let n = 0;
  await forAll((d) => d.list((x) => ({ during: x.pick(['none', 'none', 'stop', 'steer', 'newRound']), overturn: x.bool(), say: x.pick(['answer', 'answer', 'escalate']) }), 1, 5), async (questions) => {
    const id = w.plain().id;
    w.run("UPDATE effects SET status='done'");
    for (const q of questions) {
      if (w.tickets.get(id)?.status === 'ended') break;
      const a = present(w.tickets.latest(id));
      w.run("UPDATE assignments SET status='completed',cancel_kind=NULL WHERE id=?", a.id);
      w.run("UPDATE tickets SET status='waiting_user' WHERE id=?", id);
      w.run("UPDATE steers SET status='delivered' WHERE ticket_id=?", id);
      stageDelegation(w.ledger, id, a.id, '用哪个？');
      const d = present(w.all<Delegation>('SELECT * FROM delegations WHERE assignment_id=?', a.id)[0]);
      const effect = present(w.all<Effect>('SELECT * FROM effects WHERE op_id=?', `delegate:${d.id}`)[0]);
      const used = delegationCount(w.ledger, id);
      asks.length = 0;
      const running = responder.execute(effect);
      if (q.during === 'stop') w.tickets.cancel(`dc${n++}`, id);
      if (q.during === 'steer') requestSteer(w.ledger, { ticketId: id, source: 'card', text: '换个做法', op: `ds${n++}` });
      const newRound = () => w.run("INSERT INTO assignments(id,ticket_id,session_id,worker,node_id,status) VALUES(?,?,?,'fake','mac','queued')", `dr${n++}`, id, a.session_id);
      if (q.during === 'newRound') newRound();
      asks[0]?.({ decision: q.say, answer: '用甲', basis: '仓库叫法' });
      await running;
      const sent = w.all('SELECT 1 FROM steers WHERE op_id=?', `delegate:${d.id}`).length;
      // 补话让旧提问过期：这里的补话只记账，票和轮次没变时仍算当前。
      const stale = q.during === 'stop' || q.during === 'newRound';
      expect(sent).toBe(!stale && used < 2 && q.say === 'answer' ? 1 : 0);
      expect(delegationCount(w.ledger, id)).toBeLessThanOrEqual(2);
      if (sent) { hit.answered++; if (q.overturn) { overturnDelegation(w.ledger, id, d.id, 'board'); hit.overturned++; } }
      if (stale) hit.stale++;
      if (used >= 2) hit.capped++;
      if (!stale) newRound();
    }
  }, { runs: 150 });
  for (const count of Object.values(hit)) expect(count).toBeGreaterThan(10);
});
