import { MAX_TEXT_LENGTH } from '@yuan/shared';
import type { Ledger } from './db.ts';
import { Tickets } from './tickets.ts';
import { requestSteer, SteerError } from './steers.ts';

export function recoveryCard(ledger: Ledger, id: string, actionable = true): { id: string; ticketId: string; assignmentId: string } | undefined {
  const row = ledger.db.prepare('SELECT ref_id,body,status FROM inbox_items WHERE id=?').get(id) as { ref_id: string; body: string; status: string } | undefined;
  if (!row) return undefined;
  let body: { type?: string; assignment_id?: string };
  try { body = JSON.parse(row.body) as typeof body; } catch { return undefined; }
  if (body.type !== 'completion_failed' || !body.assignment_id) return undefined;
  const t = new Tickets(ledger);
  if (actionable && (row.status !== 'open' || t.get(row.ref_id)?.status !== 'waiting_user' || t.latest(row.ref_id)?.id !== body.assignment_id)) return undefined;
  return { id, ticketId: row.ref_id, assignmentId: body.assignment_id };
}
// 自动恢复与失败卡手动重试共享已有的最多两次续跑限制；自动 nudge 单独最多一次。等额度重置续上、换工人、主人暂停后继续都不是故障，不占次数。
export function retriesUsed(ledger: Ledger, ticketId: string): number {
  const recovery = (ledger.db.prepare("SELECT count(*) AS n FROM assignments a WHERE ticket_id=? AND NOT EXISTS (SELECT 1 FROM effects e WHERE json_extract(e.payload,'$.assignmentId')=a.id AND (json_extract(e.payload,'$.nudge')=1 OR json_extract(e.payload,'$.steer')=1 OR json_extract(e.payload,'$.quotaResume')=1 OR json_extract(e.payload,'$.quotaSwitch')=1 OR json_extract(e.payload,'$.ownerResume')=1))").get(ticketId) as { n: number }).n - 1;
  const manual = (ledger.db.prepare("SELECT count(*) AS n FROM steers WHERE ticket_id=? AND op_id LIKE 'inbox-retry:%'").get(ticketId) as { n: number }).n;
  return Math.max(0,recovery) + manual;
}
/** 票停在核实没过、卡还能动时的卡 id。 */
export function stuckCard(ledger: Ledger, ticketId: string): string | null {
  const row = ledger.db.prepare("SELECT id FROM inbox_items WHERE id LIKE 'completion:%' AND status='open' AND ref_id=? ORDER BY rowid DESC LIMIT 1").get(ticketId) as { id: string } | undefined;
  return row && recoveryCard(ledger, row.id) ? row.id : null;
}
/** 这张票元还能不能自己续：停在核实没过、还没续过。 */
export const canSelfRetry = (ledger: Ledger, ticketId: string): boolean => stuckCard(ledger, ticketId) !== null && retriesUsed(ledger, ticketId) < 1;
// 工人汇报进来、核实没过时元自己续一次：元看了证据写怎么改，只续一次，再不过就交 Banz。
export function selfRetry(ledger: Ledger, id: string, plan: string): unknown {
  const trimmed = plan.trim();
  if (!trimmed) throw new SteerError(400, '写清没过的是哪条、让工人怎么改');
  if ([...trimmed].length > MAX_TEXT_LENGTH) throw new SteerError(413, `text 超过 ${MAX_TEXT_LENGTH} 字`);
  return ledger.db.transaction(() => {
    const prior = ledger.db.prepare('SELECT * FROM steers WHERE op_id=?').get(`inbox-retry:${id}`);
    if (prior) return prior;
    const card = recoveryCard(ledger,id);
    if (!card) throw new SteerError(409,'这单已经不停在核实了');
    const t = new Tickets(ledger); const a = t.latest(card.ticketId);
    if (!a || !t.session(a.session_id).external_id) throw new SteerError(409,'工人的会话接不回去了，告诉主人卡在哪');
    if (retriesUsed(ledger,card.ticketId) >= 1) throw new SteerError(409,'已经续过一次了，告诉主人卡在哪');
    const text = `元看了核实证据，让你再改一次：${trimmed}\n只处理原目标，遵守原任务授权，不重试被拒动作，不修改测试来通过核实。`;
    const result = requestSteer(ledger,{ticketId:card.ticketId,text,source:'card',op:`inbox-retry:${id}`});
    ledger.db.prepare("UPDATE inbox_items SET status='resolved' WHERE id=?").run(id);
    return result;
  })();
}
