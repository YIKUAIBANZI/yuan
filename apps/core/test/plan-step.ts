import type { Ledger } from '../src/ledger/db.ts';
import type { Tickets } from '../src/ledger/tickets.ts';

/** 工人交上一份清单：finished 做完了，next 正在做，todo 还没动。at 给了就把事件和它记的事实一起挪到那个时刻。 */
export function planned(f: { ledger: Ledger; tickets: Tickets }, ticketId: string, finished: string[], o: { at?: number; next?: string; todo?: string[] } = {}): void {
  const entries = [...finished.map((content) => ({ content, status: 'completed' })), ...(o.next === undefined ? [] : [{ content: o.next, status: 'in_progress' }]), ...(o.todo ?? []).map((content) => ({ content, status: 'pending' }))];
  const event = f.tickets.event((f.tickets.latest(ticketId) as { id: string }).id, 'plan', { entries });
  if (o.at === undefined) return;
  f.ledger.db.prepare('UPDATE worker_events SET at=? WHERE id=?').run(new Date(o.at).toISOString(), event.id);
  f.ledger.db.prepare('UPDATE report_facts SET at=? WHERE op_id=?').run(o.at, `event:${event.id}`);
}
