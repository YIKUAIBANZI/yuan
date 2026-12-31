// 工人先做了再说一声的选择：不经 stageReports，也不受汇报方式和间隔限制，每条只说一次。
import { createHash } from 'node:crypto';
import type { Ticket } from '@yuan/shared';
import type { Ledger } from './db.ts';

export type WorkerChoice = { did: string; why: string; instead: string };
const SHOWN = 3;

export const isChoice = (inboundId: string): boolean => inboundId.startsWith('choice:');

/** 记下一起说的几处，合成一条，要对主人说的一起排进汇报；同一张票里说过的（续跑会重放）返回 false。going：工人还在接着做。 */
export function recordChoices(ledger: Ledger, ticket: Ticket, choices: WorkerChoice[], going: boolean): boolean {
  const { db } = ledger;
  const id = `choice:${ticket.id}:${createHash('sha256').update(choices.map(c => c.did).join('\n')).digest('hex').slice(0, 16)}`;
  const said = choices.map(c => `${c.did}${c.why && `，因为${c.why}`}。`);
  const options = choices.flatMap(c => c.instead ? [`[[${c.instead}]]`] : []).join(' ');
  const text = `「${ticket.title}」：${said.length === 1 ? said[0] : `先定了 ${said.length} 处。\n${said.map(s => `- ${s}`).join('\n')}\n`}${going ? '接着往下做。' : ''}${options && `\n${options}`}`;
  // 专岗派的工人不直接对主人说话：只记下，随结果交给专岗。
  const quiet = forBot(ticket);
  return db.transaction(() => {
    if (!db.prepare("INSERT OR IGNORE INTO inbound(id,source,thread_id,ticket_id,body,created_at,processed) VALUES(?,'report',?,?,?,?,?)")
      .run(id, ticket.origin_thread_id, ticket.id, text, new Date().toISOString(), quiet ? 1 : 0).changes) return false;
    if (!quiet) db.prepare('INSERT INTO report_batches(op_id,inbound_id,thread_id,fact_ids,text) VALUES(?,?,?,?,?)').run(id, id, ticket.origin_thread_id, '[]', text);
    return !quiet;
  })();
}

export const forBot = (ticket: Pick<Ticket, 'mandate'>): boolean => !!(JSON.parse(ticket.mandate) as { for_ticket?: string }).for_ticket;

/** 一张票最近几条先做了的选择，旧的在前。 */
export function choicesOf(ledger: Ledger, ticketId: string): string[] {
  return (ledger.db.prepare("SELECT body FROM inbound WHERE ticket_id=? AND id LIKE 'choice:%' ORDER BY rowid DESC LIMIT ?").pluck().all(ticketId, SHOWN) as string[]).reverse();
}
