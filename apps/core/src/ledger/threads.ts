import type { ArchiveEvent, ThreadView } from '@yuan/shared';
import type { Ledger } from './db.ts';
// 左栏对话各有自己的线程（thr-cnv-…），它们由对话列表管，不算主线的线索。
const ofConv = (id: string): boolean => id.startsWith('thr-cnv-');
const second = (at: string): number => Math.floor(Date.parse(at) / 1000) || 0;
export function listThreads(ledger: Ledger, messages: readonly ArchiveEvent[]): ThreadView[] {
  const rows = (ledger.db.prepare('SELECT id,title,status,updated_at FROM threads ORDER BY rowid').all() as {id:string;title:string|null;status:string;updated_at:string|null}[]).filter(t => !ofConv(t.id));
  const known = new Map(rows.map(t => [t.id,t]));
  // 一遍过：每条线程留第一句和最后一句。票和话一多，逐线程扫全部流水就是平方。
  const first = new Map<string,ArchiveEvent>(); const last = new Map<string,ArchiveEvent>(); const order = new Map<string,number>();
  messages.forEach((e,i) => {
    order.set(e.thread_id,i);
    if ((e.type !== 'user_message' && e.type !== 'assistant_message') || ofConv(e.thread_id)) return;
    if (!first.has(e.thread_id)) first.set(e.thread_id,e);
    last.set(e.thread_id,e);
    if (!known.has(e.thread_id)) known.set(e.thread_id,{id:e.thread_id,title:null,status:'open',updated_at:e.recorded_at});
  });
  return [...known.values()].map(t => {
    const head = first.get(t.id);
    return {id:t.id,title:t.title || [...(head?.text ?? t.id)].slice(0,40).join(''),status:t.status,updated_at:last.get(t.id)?.recorded_at ?? t.updated_at ?? '',first_event_id:head?.event_id ?? null};
  // 流水写的是到秒的本地时刻，派活写的是带毫秒的 UTC：按字面比会错位，比到秒，同一秒的看流水先后。
  }).sort((a,b) => second(b.updated_at) - second(a.updated_at) || (order.get(b.id) ?? -1) - (order.get(a.id) ?? -1) || b.id.localeCompare(a.id));
}
