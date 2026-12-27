import type { AssistantMessage } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { dispatchReceipts } from '../ledger/receipts.ts';
import { readArchive } from '../memory/archive.ts';
import { settleByReport } from '../bots/assign.ts';
import { relayTurnId, replyEffects } from './turns.ts';

// 每次启动重放全部流水：一条一提交时一年的量要近两秒，包成一个事务；中途崩了整体回滚，下次启动重来。
// 流水写了、账本没写的回复照正常发布补齐：渠道发送、产物文件、专岗收尾同一事务入账。turns 行留给 recoverInterrupted 收。
export function reconcile(dataDir: string, deviceId: string, ledger: Ledger): void {
  const events = readArchive(dataDir, deviceId);
  const said = new Map<string, AssistantMessage>();
  for (const event of events) if (event.type === 'assistant_message' && !said.has(event.turn_id)) said.set(event.turn_id, event);
  const files = ledger.db.prepare('SELECT path FROM agent_files WHERE turn_id=? ORDER BY rowid');
  ledger.db.transaction(() => {
    for (const event of events) if (event.type === 'user_message') ledger.recordUser(event);
    for (const event of events) if (event.type === 'assistant_message' && !ledger.hasReply(event.turn_id)) {
      const attached = (files.all(event.turn_id) as { path: string }[]).map((f) => f.path);
      const relayed = said.get(relayTurnId(event.turn_id));
      ledger.publish(event, dispatchReceipts(ledger, event.turn_id, event.inbound_ids), replyEffects(ledger, event, { inboundIds: event.inbound_ids, files: attached, relayed }));
      if (relayed) ledger.publish(relayed);
      settleByReport(ledger, event.inbound_ids, event.text, attached);
    }
  })();
}
