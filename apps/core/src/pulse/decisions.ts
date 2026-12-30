import type { Ledger } from '../ledger/db.ts';
import { dispatchReceipts } from '../ledger/receipts.ts';
import { oneLine } from '../suggest/generate.ts';
import { night } from './store.ts';

export type DispatchFact = { ticketId: string; title: string; goal: string; worker: string; continued: boolean; /** worker 是专岗的名字。 */ bot?: boolean };

export function pulseStep(body: string): string | null {
  const block = /<yuan_data kind="pulse">\n([\s\S]*?)\n<\/yuan_data>/.exec(body)?.[1];
  return block?.split('\n').find((line) => line.startsWith('先做的部分：'))?.slice('先做的部分：'.length) ?? null;
}

/** 只描述已入队的动作，不把派工当作交付。回放和前台兜底共用这句。 */
export function dispatchNotice(facts: DispatchFact[], told: ReadonlySet<string> = new Set()): string {
  const seen = new Set(told);
  return facts.filter((f) => !seen.has(f.ticketId) && !!seen.add(f.ticketId)).map((f) => {
    const step = oneLine(f.goal.split(/[。！？!?\n]/)[0] ?? '');
    const first = step.length <= 100 ? step : `${step.slice(0, 100).replace(/[，、：][^，、：]*$/, '')}…`;
    return `「${oneLine(f.title).slice(0, 80)}」已${f.bot ? `交给「${f.worker}」` : f.continued ? `交给 ${f.worker} 续做` : `派给 ${f.worker}`}，先做：${first}；结果回来再交代。`;
  }).join('\n');
}

/** 只管后台「先做」的轮；主人插话或其他定时继续走原来的回复流程。 */
export function pulseTurn(ledger: Ledger, inboundIds: string[]): { at: string; manual: number }[] {
  const q = ledger.db.prepare("SELECT at,manual FROM pulse_runs WHERE inbound_id=? AND kind='do'");
  return inboundIds.flatMap((id) => q.all(id) as { at: string; manual: number }[]);
}

export function heldNotice(runs: { at: string; manual: number }[], now: Date, timezone: string): boolean {
  return runs.some((r) => !r.manual && (night(new Date(r.at), timezone) || night(now, timezone)));
}

export function noticeForTurn(ledger: Ledger, turnId: string, inboundIds: string[]): string {
  const told = new Set((ledger.db.prepare("SELECT ticket_ref FROM reply_notes WHERE kind='dispatch_receipt'").all() as { ticket_ref: string }[]).map((r) => r.ticket_ref));
  const q = ledger.db.prepare(`SELECT t.id AS ticketId,t.title,t.goal,COALESCE(b.name,a.worker) AS worker,b.id IS NOT NULL AS bot,json_type(t.mandate,'$.continue_from') IS NOT NULL AS continued
    FROM tickets t LEFT JOIN bots b ON b.id=t.bot_id LEFT JOIN assignments a ON a.ticket_id=t.id WHERE t.id=? AND COALESCE(b.id,a.id) IS NOT NULL ORDER BY a.rowid LIMIT 1`);
  const facts = dispatchReceipts(ledger, turnId).flatMap((r) => q.all(r.ticket_ref) as (Omit<DispatchFact, 'continued' | 'bot'> & { continued: number; bot: number })[]);
  const pulse = ledger.db.prepare("SELECT p.title,i.body FROM pulse_runs p JOIN inbound i ON i.id=p.inbound_id WHERE p.inbound_id=? AND p.kind='do'");
  const picked = inboundIds.flatMap((id) => pulse.all(id) as { title: string; body: string }[])[0];
  return dispatchNotice(facts.map((f) => ({ ...f, title: picked?.title ?? f.title, goal: picked ? pulseStep(picked.body) ?? f.goal : f.goal, continued: !!f.continued, bot: !!f.bot })), told);
}
