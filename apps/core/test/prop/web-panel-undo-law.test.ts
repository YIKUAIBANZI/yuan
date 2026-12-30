import { expect, it } from 'vitest';
import { memoryFixture } from '../memory-fixture.ts';
import { present } from '../helpers.ts';
import { explore } from './kit.ts';
import { Tickets } from '../../src/ledger/tickets.ts';
import { TaskPanel } from '../../src/ledger/task-panel.ts';
import { requestSteer } from '../../src/ledger/steers.ts';
import { panelCatalog } from '../../src/http/task-panel.ts';

it('移除在八秒内可撤、到期只提交一次，同一条最多一个待提交，每次生效版本号加一', () => {
  const f = memoryFixture(); const tickets = new Tickets(f.ledger); const { db } = f.ledger;
  const id = tickets.dispatch('甲', { title: '甲', goal: '甲', repo: null, worker: 'fake', threadId: 'thr-main', nodeId: 'test' }).id;
  tickets.setState(id, 'running', null); const a = present(tickets.latest(id)).id;
  tickets.transition(a, 'starting'); tickets.transition(a, 'running'); tickets.transition(a, 'completed'); tickets.setState(id, 'ended', 'done');
  const panel = new TaskPanel(f.ledger, () => panelCatalog(f.ledger, 'Asia/Shanghai'));
  const ref = { kind: 'task' as const, id }; const T0 = Date.now() + 1e9;
  // 时钟也放进账本，跟着回滚。
  db.exec('CREATE TEMP TABLE clock(t INTEGER); INSERT INTO clock VALUES(0); CREATE TEMP TABLE done(op TEXT, how TEXT)');
  const now = () => T0 + (db.prepare('SELECT t FROM clock').pluck().get() as number);
  const rev = () => panel.snapshot().rev;
  const pending = () => db.prepare("SELECT id,due_at FROM task_panel_drop_ops WHERE state='pending'").all() as { id: string; due_at: number }[];
  const bumped = (act: () => unknown) => { const before = rev(); act(); expect(rev()).toBe(before + 1); };
  let again = 0;
  const ops: Record<string, () => void> = {
    移除: () => bumped(() => panel.drop(ref, rev(), now())),
    撤销: () => { const op = present(pending()[0]).id; bumped(() => panel.undo(op, now())); db.prepare("INSERT INTO done VALUES(?,'undo')").run(op); },
    到期: () => {
      const ids = pending().filter((p) => p.due_at <= now()).map((p) => p.id); const before = rev();
      const changed = panel.commitDue(now());
      expect(changed).toHaveLength(ids.length); expect(rev()).toBe(before + (ids.length ? 1 : 0));
      for (const op of ids) db.prepare("INSERT INTO done VALUES(?,'commit')").run(op);
      if (!ids.length) throw new Error('没有到期的');
    },
    过1毫秒: () => { db.exec('UPDATE clock SET t=t+1'); },
    过7999: () => { db.exec('UPDATE clock SET t=t+7999'); },
    过8000: () => { db.exec('UPDATE clock SET t=t+8000'); },
    接着做: () => { requestSteer(f.ledger, { ticketId: id, text: '接着做', source: 'router', op: `again-${again++}`, reopen: true }); },
  };
  let checked = 0; let both = 0;
  const found = explore(db, {
    ops, depth: 6,
    key: () => JSON.stringify([tickets.get(id)?.status, pending().map((p) => p.due_at - now()).map((d) => Math.max(d, 0)), panel.snapshot().items.map((i) => !!i.dismissed_at), db.prepare('SELECT how FROM done ORDER BY rowid').pluck().all().slice(-2)]),
    invariant: () => {
      expect(pending().length).toBeLessThanOrEqual(1);
      // 重新开工的当场作废待提交的移除，不等到期。
      if (tickets.get(id)?.status !== 'ended') expect(pending()).toEqual([]);
      expect(db.prepare('SELECT op FROM done GROUP BY op HAVING count(*)>1').all()).toEqual([]);
      for (const p of pending()) {
        const can = (act: () => boolean) => { db.exec('SAVEPOINT can'); try { return act(); } catch { return false; } finally { db.exec('ROLLBACK TO can'); db.exec('RELEASE can'); } };
        const undo = can(() => { panel.undo(p.id, now()); return true; }); const commit = can(() => panel.commitDue(now()).length > 0);
        expect([undo, commit]).toEqual(p.due_at > now() ? [true, false] : [false, true]);
        checked++; if (p.due_at === now()) both++;
      }
    },
  });
  expect(checked).toBeGreaterThan(10); expect(both).toBeGreaterThan(0);
  expect(found.states).toBe(38);
});
