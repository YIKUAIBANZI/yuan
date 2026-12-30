import { readFileSync } from 'node:fs';
import type { ActionReceiptView } from '@yuan/shared/receipts';
import type { Steer } from '@yuan/shared';
import type { Ledger, StoredReplyNote } from './db.ts';
import { steerWording } from './steers.ts';
import { Tickets } from './tickets.ts';
import { memoryPath } from '../memory/paths.ts';
import { parseMemory } from '../memory/format.ts';
import { redact } from '../memory/redact.ts';

// 派单回执只看本回合实际入队的 start_assignment，不看回复里写了什么；按前缀取一段（「;」是「:」的下一个字符），用得上 op_id 的唯一索引，也避开 LIKE 通配符。
// 交给专岗的票同理：这一轮开的、回答过和补过话的，和这一轮转述的专岗交回。
// +rowid 是不让 SQLite 为了省排序去按行号扫全表，好用上那两条部分索引。
export function dispatchReceipts(ledger: Ledger, turnId: string, inboundIds: string[] = []): StoredReplyNote[] {
  const effects = ledger.db.prepare("SELECT payload FROM effects WHERE kind='start_assignment' AND op_id>=? AND op_id<? ORDER BY rowid").all(`dispatch:${turnId}:`, `dispatch:${turnId};`) as { payload: string }[];
  const assigned = ledger.db.prepare("SELECT id FROM tickets WHERE bot_id IS NOT NULL AND substr(json_extract(mandate,'$.op'),1,?)=? ORDER BY +rowid").all(`assign:${turnId}:`.length, `assign:${turnId}:`) as { id: string }[];
  const told = (prefix: string) => ledger.db.prepare("SELECT ticket_id id FROM inbound WHERE source='assign' AND substr(json_extract(body,'$.op'),1,?)=? ORDER BY +rowid").all(prefix.length, prefix) as { id: string }[];
  const back = inboundIds.length ? ledger.db.prepare(`SELECT ticket_id id FROM inbound WHERE source='bot' AND id IN (${inboundIds.map(() => '?').join(',')}) ORDER BY rowid`).all(...inboundIds) as { id: string }[] : [];
  return [...new Set([...effects.map((e) => (JSON.parse(e.payload) as { ticketId: string }).ticketId), ...[...assigned, ...told(`answer:${turnId}:`), ...told(`steer_bot:${turnId}:`), ...back].map((r) => r.id)])].map((ticket_ref) => ({ kind: 'dispatch_receipt', ticket_ref }));
}

export function recordReceipt(ledger: Ledger, turnId: string, kind: ActionReceiptView['kind'], ref: string, opId: string): void {
  ledger.db.prepare('INSERT OR IGNORE INTO action_receipts(turn_id,kind,ref,op_id,created_at) VALUES(?,?,?,?,?)')
    .run(turnId, kind, ref, opId, new Date().toISOString());
}

export function receiptViews(ledger: Ledger, dataDir: string, threadId: string): Record<string, ActionReceiptView[]> {
  const rows = ledger.db.prepare(`SELECT r.turn_id,r.kind,r.ref FROM action_receipts r
    WHERE EXISTS (SELECT 1 FROM inbound i WHERE r.turn_id='turn-'||i.id AND COALESCE(i.thread_id,'thr-main')=?) ORDER BY r.id`).all(threadId) as Omit<ActionReceiptView, 'text'>[];
  const result: Record<string, ActionReceiptView[]> = {};
  const tickets = new Tickets(ledger);
  for (const row of rows) {
    let text: string;
    if (row.kind === 'steer') {
      const steer = ledger.db.prepare('SELECT * FROM steers WHERE id=?').get(row.ref) as Steer | undefined;
      if (!steer) continue;
      text = steerWording(steer);
    } else if (row.kind === 'stop') {
      const ticket = tickets.get(row.ref); const a = tickets.latest(row.ref);
      if (!ticket) continue;
      const confirmed = (ticket.status === 'ended' && ticket.outcome === 'cancelled') || (a?.status === 'stopped' && a.cancel_kind === 'user');
      text = `「${ticket.title}」${confirmed ? '已确认停止' : '已请求停止，等工人确认'}`;
    } else {
      const hash = row.ref.lastIndexOf('#'); const file = row.ref.slice(0, hash); const id = row.ref.slice(hash + 1);
      try {
        const item = parseMemory(readFileSync(memoryPath(dataDir, `memory/${file}`, ['memory']), 'utf8')).items.find(i => i.id === id);
        // 条目被忘掉后，不从历史摘要复活旧内容。
        if (!item) continue;
        text = `已记住：${item.text}（${file}）`;
      } catch { continue; }
    }
    (result[row.turn_id] ??= []).push({ ...row, text: redact(text).text });
  }
  return result;
}
