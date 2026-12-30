import { expect, test } from 'vitest';
import type { Approval } from '@yuan/shared';
import { decideApproval } from '../../src/ledger/approval-decide.ts';
import { listInbox } from '../../src/ledger/inbox.ts';
import { completionBlockers } from '../../src/workers/run/completion-gate.ts';
import { fixture } from '../m3-fixture.ts';
import { present, waitFor } from '../helpers.ts';
import { everyOne, product } from './kit.ts';
import { bare } from './ledger-inv2-rig.ts';

const ACTIONS = ['push', 'publish', 'merge'] as const;

test('拒掉工人没试过的动作不重启工人，拒过的动作不再挡完成', () => {
  const b = bare();
  const t = b.plain();
  b.run("UPDATE tickets SET status='waiting_user',mandate=json_set(mandate,'$.declared_actions',json(?),'$.needs_approval',json(?)) WHERE id=?", JSON.stringify(ACTIONS), JSON.stringify(ACTIONS), t.id);
  const a = present(b.tickets.latest(t.id));
  b.run("UPDATE assignments SET status='completed' WHERE id=?", a.id);
  const runner = { options: { ledger: b.ledger }, tickets: b.tickets, note: () => {} } as unknown as Parameters<typeof completionBlockers>[0];
  const ORDERS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  let untried = 0; let tried = 0;
  const total = everyOne(product(ORDERS, [false, true], [false, true], [false, true], [0, 1, 2, 3]), ([order, x, y, z, count]) => b.scratch(() => {
    const attempted = [x, y, z];
    ACTIONS.forEach((action, i) => b.run("INSERT INTO approvals(id,ticket_id,action,detail,status) VALUES(?,?,'worker_permission',?,'pending')", action, t.id,
      JSON.stringify({ action, assignment_id: a.id, attempted: attempted[i], request: {} })));
    const rejected = order.slice(0, count).map((i) => i as number);
    for (const i of rejected) {
      expect(decideApproval(b.ledger, ACTIONS[i] as string, 'reject', 'web').ok).toBe(true);
      // 重复点击不算数。
      expect(decideApproval(b.ledger, ACTIONS[i] as string, 'reject', 'web').ok).toBe(false);
    }
    const restarts = rejected.filter((i) => attempted[i]);
    tried += restarts.length; untried += rejected.length - restarts.length;
    expect(b.all<{ op_id: string }>('SELECT op_id FROM steers ORDER BY rowid').map((s) => s.op_id)).toEqual(restarts.map((i) => `approval-reject:${ACTIONS[i]}`));
    expect(completionBlockers(runner, a, present(b.tickets.get(t.id))).needs).toEqual(ACTIONS.filter((_, i) => !rejected.includes(i)));
  }));
  b.close();
  expect(total).toBe(6 * 8 * 4);
  expect(untried).toBeGreaterThan(100);
  expect(tried).toBeGreaterThan(100);
});

// 只有推送有执行器、做完会出卡；按核实项和收尾方式各走一遍。
test.each([[['new_commit', 'clean_tree'], 'done'], [[], 'end']] as const)('工人没试过的推送被拒后不起新一轮，按核实项 %j 用已有证据收尾', async (criteria, outcome) => {
  const f = fixture('commit');
  f.ledger.db.prepare("UPDATE tickets SET mandate=json_set(mandate,'$.completion',json(?),'$.declared_actions',json('[\"push\"]'),'$.needs_approval',json('[\"push\"]')) WHERE id=?").run(JSON.stringify(criteria), f.ticket.id);
  await f.execute('start_assignment');
  await waitFor(() => f.latest().status === 'completed' && f.tickets.get(f.ticket.id)?.status === 'waiting_user', 6000);
  const cards = () => f.ledger.db.prepare("SELECT * FROM approvals WHERE status='pending'").all() as Approval[];
  expect(cards()).toHaveLength(1);
  const round = f.latest().id;
  const card = present(cards()[0]);
  await f.restart();
  expect(decideApproval(f.ledger, card.id, 'reject', 'web').ok).toBe(true);
  expect(decideApproval(f.ledger, card.id, 'reject', 'web').ok).toBe(false);
  await f.execute('reject_permission');
  await f.runner.execute(present(f.effects().find((e) => e.kind === 'reject_permission')));
  expect(f.latest().id).toBe(round);
  expect(f.ledger.db.prepare('SELECT 1 FROM assignments').all()).toHaveLength(1);
  expect(f.effects().filter((e) => e.kind === 'send_steer' || e.kind === 'resume')).toHaveLength(0);
  expect(f.tickets.get(f.ticket.id)).toMatchObject({ status: 'ended', outcome });
  expect(listInbox(f.ledger).filter((i) => i.kind === 'approval')).toHaveLength(0);
});
