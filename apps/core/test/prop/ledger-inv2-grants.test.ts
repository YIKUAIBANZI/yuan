import { afterAll, expect, test } from 'vitest';
import { addApproval } from '../../src/ledger/inbox.ts';
import { decideApproval } from '../../src/ledger/approval-decide.ts';
import { grantDetail, liveGrants, useOnceGrants } from '../../src/ledger/task-grants.ts';
import { requestSteer } from '../../src/ledger/steers.ts';
import { bare } from './ledger-inv2-rig.ts';
import { explore } from './kit.ts';

const w = bare();
afterAll(() => w.close());

test('票结束过一次，之前的临时授权就一直是收回的（五步内）', () => {
  const id = w.plain().id;
  const round = (w.tickets.latest(id) as { id: string }).id;
  w.ledger.db.exec(`CREATE TEMP TABLE before_end(id TEXT);
    CREATE TEMP TRIGGER snap AFTER UPDATE OF status ON tickets WHEN NEW.status='ended' BEGIN INSERT INTO before_end SELECT id FROM task_grants WHERE ticket_id=NEW.id; END;`);
  let n = 0; let covered = 0;
  const need = (ok: boolean) => { if (!ok) throw new Error('这一步现在做不了'); };
  const pending = () => w.all<{ id: string }>("SELECT id FROM approvals WHERE status='pending' ORDER BY rowid DESC LIMIT 1")[0]?.id;
  const ask = (scope: 'once' | 'ticket') => () => { need(w.all('SELECT 1 FROM approvals').length < 2); addApproval(w.ledger, id, 'task_grant', grantDetail(round, { grant: { can: 'read', path: '/tmp/x' }, scope, why: 'w' })); };
  const ops = {
    要一次: ask('once'),
    要整票: ask('ticket'),
    批: () => { const a = pending(); need(!!a); need(decideApproval(w.ledger, a as string, 'approve', 'board').ok); },
    用掉: () => useOnceGrants(w.ledger, id, round),
    正常结束: () => w.tickets.setState(id, 'ended', 'done'),
    直接写结束: () => { w.run("UPDATE tickets SET status='ended',outcome='done' WHERE id=?", id); },
    停止: () => { w.tickets.cancel(`c${n++}`, id); },
    重开: () => { need(w.tickets.get(id)?.status === 'ended'); requestSteer(w.ledger, { ticketId: id, source: 'router', text: '接着', op: `r${n++}`, reopen: true }); },
  };
  const key = () => JSON.stringify([w.all('SELECT status,outcome FROM tickets'), w.all('SELECT status FROM assignments'), w.all('SELECT status FROM approvals ORDER BY rowid'),
    w.all('SELECT scope,used_by IS NOT NULL AS u,revoked_at IS NOT NULL AS r,id IN (SELECT id FROM before_end) AS e FROM task_grants ORDER BY rowid')]);
  const r = explore(w.ledger.db, { ops, key, depth: 5, invariant: () => {
    const old = w.all<{ id: string; revoked_at: string | null }>('SELECT DISTINCT g.id,g.revoked_at FROM task_grants g JOIN before_end b ON b.id=g.id');
    const live = liveGrants(w.ledger, id, round).map((g) => g.id);
    for (const g of old) { expect(g.revoked_at).not.toBeNull(); expect(live).not.toContain(g.id); covered++; }
    if (w.tickets.get(id)?.status === 'ended') expect(w.all('SELECT 1 FROM task_grants WHERE revoked_at IS NULL')).toEqual([]);
  } });
  expect(r.states).toBeGreaterThan(50);
  expect(covered).toBeGreaterThan(20);
});
