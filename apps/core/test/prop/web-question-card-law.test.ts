import { expect, it } from 'vitest';
import { boardClient, present } from '../helpers.ts';
import { memoryFixture } from '../memory-fixture.ts';
import { answerQuestion, escalateDelegation, stageDelegation } from '../../src/ledger/delegations.ts';
import { listInbox } from '../../src/ledger/inbox.ts';
import { requestPause } from '../../src/ledger/pause.ts';
import { requestSteer } from '../../src/ledger/steers.ts';
import { Tickets } from '../../src/ledger/tickets.ts';

it('任意先后收卡、回答、补话、暂停、停止后，说在问你的票总有问题卡可答', async () => {
  const f = memoryFixture(); const { db } = f.ledger; const tickets = new Tickets(f.ledger);
  const client = await boardClient(f.dataDir, 8765, f.send);
  const id = tickets.dispatch('甲', { title: '甲', goal: '甲', repo: null, worker: 'fake', threadId: 'thr-main', nodeId: 'test' }).id;
  tickets.setState(id, 'running', null); const a = present(tickets.latest(id)).id;
  tickets.transition(a, 'starting'); tickets.transition(a, 'running');
  stageDelegation(f.ledger, id, a, '旧接口删不删？');
  tickets.transition(a, 'completed'); tickets.setState(id, 'waiting_user', null);
  escalateDelegation(f.ledger, db.prepare('SELECT * FROM delegations').get() as Parameters<typeof escalateDelegation>[1], '要你定');
  const card = () => (db.prepare("SELECT id FROM inbox_items WHERE kind='question'").get() as { id: string }).id;
  let op = 0;
  const ops: Record<string, () => unknown> = {
    收卡: async () => { const r = await client(`/api/inbox/${card()}/resolve`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); if (r.status !== 200) throw new Error(`${r.status}`); },
    回答: () => answerQuestion(f.ledger, card(), '删'),
    补话: () => requestSteer(f.ledger, { ticketId: id, text: '接着做', source: 'router', op: `s${op++}` }),
    暂停: () => { if (!requestPause(tickets, `p${op++}`, id)) throw new Error('不在做'); },
    停止: () => tickets.cancel(`c${op++}`, id),
  };
  const states = new Set<string>(); let waiting = 0; let collected = 0; let steps = 0;
  const visit = async (left: number, path: string[]) => {
    const view = present(tickets.view(id));
    const open = listInbox(f.ledger).filter((i) => i.kind === 'question' && i.status === 'open');
    states.add(JSON.stringify([view.ticket_status, view.status, view.waiting_on, open.length]));
    if (view.waiting_on === 'question') { waiting++; expect(open, path.join(' ')).toHaveLength(1); }
    if (view.ticket_status === 'waiting_user' && !open.length) {
      if (path.includes('收卡')) collected++;
      // 没有卡时不能还说在问，并且得有别的路往下走。
      expect(view.waiting_on, path.join(' ')).not.toBe('question');
      expect(view.controls?.length, path.join(' ')).toBeGreaterThan(0);
    }
    if (!left) return;
    for (const [name, run] of Object.entries(ops)) {
      db.exec('SAVEPOINT q'); steps++;
      try {
        let ok = true;
        try { await run(); } catch { ok = false; }
        if (ok) await visit(left - 1, [...path, name]);
      } finally { db.exec('ROLLBACK TO q'); db.exec('RELEASE q'); }
    }
  };
  await visit(4, []);
  expect(waiting).toBeGreaterThan(0); expect(collected).toBeGreaterThan(0);
  expect({ states: states.size, steps }).toEqual({ states: 3, steps: 245 });
});
