import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { panelCatalog } from '../../../core/src/http/task-panel.ts';
import { Ledger } from '../../../core/src/ledger/db.ts';
import { delegationCurrent, escalateDelegation, stageDelegation } from '../../../core/src/ledger/delegations.ts';
import { addApproval, completionCard, listInbox } from '../../../core/src/ledger/inbox.ts';
import { resumeParked, settlePaused } from '../../../core/src/ledger/pause.ts';
import { Tickets } from '../../../core/src/ledger/tickets.ts';
import { takeOver } from '../../../core/src/workers/takeover.ts';
import { groupTasks } from '../../src/ui-state.ts';
import { waitingOf } from '../../src/waiting.ts';
import type { Assignment, Delegation } from '@yuan/shared';
import { explore } from '../../../core/test/prop/kit.ts';

const closers: (() => void)[] = [];
afterEach(() => { for (const close of closers.splice(0)) close(); });

function world() {
  const dir = mkdtempSync(join(tmpdir(), 'yuan-prop-panel-'));
  const ledger = new Ledger(dir); const tickets = new Tickets(ledger);
  closers.push(() => { ledger.close(); rmSync(dir, { recursive: true, force: true }); });
  const ticket = tickets.dispatch('panel', { title: '活', goal: '做', repo: dir, worker: 'first', threadId: 'thr-main', nodeId: 'mac', completion: [] });
  const id = ticket.id;
  const a = () => tickets.latest(id) as Assignment;
  const run = () => { if (a().status === 'queued') tickets.transition(a().id, 'starting'); if (a().status === 'starting') tickets.transition(a().id, 'running'); };
  const settle = (status: 'completed' | 'failed') => { run(); tickets.transition(a().id, status); tickets.setState(id, 'waiting_user', null); };
  const alive = () => { if (tickets.get(id)?.status === 'ended') throw new Error('结束了'); };
  const ops: Record<string, () => void> = {
    开工: () => { alive(); if (a().status !== 'queued') throw new Error('已开'); run(); tickets.setState(id, 'running', null); },
    交卷停下: () => { alive(); settle('completed'); },
    出错停下: () => { alive(); settle('failed'); },
    问元: () => { alive(); if (a().status !== 'completed') throw new Error('没停'); const before = count(); stageDelegation(ledger, id, a().id, '要不要'); if (count() === before) throw new Error('问过了'); },
    元转给主人: () => { const d = ledger.db.prepare("SELECT * FROM delegations WHERE status='pending'").get() as Delegation | undefined; if (!d || !delegationCurrent(ledger, d)) throw new Error('没得转'); escalateDelegation(ledger, d, '拿不准'); },
    要批: () => { alive(); if (listInbox(ledger).some((i) => i.kind === 'approval')) throw new Error('有了'); addApproval(ledger, id, 'worker_permission', { action: 'x' }); },
    核实没过: () => { alive(); completionCard(ledger, id, a().id, {}); },
    暂停: () => { if (!tickets.pause(`p${a().id}`, id)) throw new Error('不能停'); },
    停稳: () => { if (a().status !== 'stop_requested') throw new Error('没在停'); tickets.transition(a().id, 'stopped'); settlePaused(tickets, a(), undefined, () => false); },
    继续: () => { if (!resumeParked(tickets, id)) throw new Error('没停着'); },
    没做成: () => { alive(); if (!['completed', 'failed'].includes(a().status)) settle('failed'); tickets.setState(id, 'ended', 'failed'); },
    做完: () => { alive(); if (a().status !== 'completed') settle('completed'); tickets.setState(id, 'ended', 'done'); },
    换人接手: () => {
      const r = takeOver({ ledger, prepare: (args) => ({ ok: true, input: { title: args.title, goal: args.goal, repo: dir, worker: args.worker ?? 'second', threadId: 'thr-main', nodeId: 'mac', completion: [], continueFrom: { ticket_id: id, title: '活', worker: 'first', reason: '没做成' } } }) }, id, 'second');
      if (!r.ok || r.ticket_id === id) throw new Error('没另开');
    },
  };
  const count = () => (ledger.db.prepare('SELECT count(*) AS n FROM delegations').get() as { n: number }).n;
  const core = () => panelCatalog(ledger, 'Asia/Shanghai').filter((e) => e.kind === 'task' && e.scope === 'waiting').map((e) => e.id).sort();
  const board = () => waitingOf({ grouped: groupTasks(tickets.list(), listInbox(ledger)), taskConvs: [], channels: [], skills: 0 }, [])
    .list.flatMap((e) => e.kind === 'task' ? [e.task.id] : []).sort();
  const key = () => JSON.stringify([
    ledger.db.prepare('SELECT status,outcome FROM tickets ORDER BY rowid').all(),
    ledger.db.prepare('SELECT status,cancel_kind FROM assignments ORDER BY rowid').all(),
    ledger.db.prepare("SELECT kind,status FROM inbox_items WHERE status='open' ORDER BY kind").all(),
    ledger.db.prepare('SELECT status FROM delegations ORDER BY rowid').all(),
  ]);
  return { ledger, tickets, ops, key, core, board };
}

it('任意账本状态下，没被接手的任务，元和看板的等你清单一样', () => {
  const w = world();
  let waiting = 0; let delegating = 0; let paused = 0;
  const r = explore(w.ledger.db, {
    ops: w.ops, key: w.key, depth: 6,
    invariant: () => {
      const views = w.tickets.list();
      const board = w.board();
      const taken = new Set(views.filter((t) => t.taken_over_by).map((t) => t.id));
      expect(w.core().filter((x) => !taken.has(x))).toEqual(board);
      if (board.length) waiting++;
      if (views.some((t) => t.waiting_on === 'delegating')) delegating++;
      if (views.some((t) => t.waiting_on === 'paused')) paused++;
    },
  });
  expect(r.states).toBeGreaterThan(100);
  expect(waiting).toBeGreaterThan(30);
  expect(delegating).toBeGreaterThan(2);
  expect(paused).toBeGreaterThan(2);
});

// 活着的缺口：看板不单列被接手的旧票，元的面板还把带着没答的卡的旧票算进等你。
it.fails('任意账本状态下元和看板的等你清单一样：收缩到要批、没做成、换人接手', () => {
  const w = world();
  for (const op of ['开工', '要批', '没做成', '换人接手']) w.ops[op]?.();
  expect(w.core()).toEqual(w.board());
});
