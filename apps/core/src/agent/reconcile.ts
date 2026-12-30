import type { AssistantMessage } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { dispatchReceipts } from '../ledger/receipts.ts';
import { readArchive } from '../memory/archive.ts';
import { relayTurnId, replyEffects } from './turns.ts';

// 每次启动拿全部流水对一遍账本，只补缺的；包成一个事务，中途崩了整体回滚，下次启动重来。
// 流水写了、账本没写的回复照正常发布补齐：渠道发送、产物文件同一事务入账。turns 行和专岗的票留给 recoverInterrupted 收。
export function reconcile(dataDir: string, deviceId: string, ledger: Ledger): void {
  const events = readArchive(dataDir, deviceId);
  const said = new Map<string, AssistantMessage>();
  for (const event of events) if (event.type === 'assistant_message' && !said.has(event.turn_id)) said.set(event.turn_id, event);
  const files = ledger.db.prepare('SELECT path FROM agent_files WHERE turn_id=? ORDER BY rowid');
  ledger.db.transaction(() => {
    ledger.replayUsers(events.filter((event) => event.type === 'user_message'));
    const replied = new Set(ledger.db.prepare('SELECT turn_id FROM replies').pluck().all());
    // 前面的一句可能刚把后面的也补上（另署名转的那句），所以缺的还要现查一次。
    for (const event of events) if (event.type === 'assistant_message' && !replied.has(event.turn_id) && !ledger.hasReply(event.turn_id)) {
      const attached = (files.all(event.turn_id) as { path: string }[]).map((f) => f.path);
      const relayed = said.get(relayTurnId(event.turn_id));
      ledger.publish(event, dispatchReceipts(ledger, event.turn_id, event.inbound_ids), replyEffects(ledger, event, { inboundIds: event.inbound_ids, files: attached, relayed }));
      if (relayed) ledger.publish(relayed);
    }
  })();
}
