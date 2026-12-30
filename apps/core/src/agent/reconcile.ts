import type { AssistantMessage } from '@yuan/shared';
import { botOfConv } from '../bots/store.ts';
import type { Inbound, Ledger } from '../ledger/db.ts';
import { dispatchReceipts } from '../ledger/receipts.ts';
import { readArchive } from '../memory/archive.ts';
import { relayOf } from './run/turn.ts';
import { relayTurnId, replyEffects } from './turns.ts';
import type { TurnSource } from './types.ts';

// 每次启动拿全部流水对一遍账本，只补缺的；包成一个事务，中途崩了整体回滚，下次启动重来。
// 流水写了、账本没写的回复照正常发布补齐：渠道发送、产物文件同一事务入账。turns 行和专岗的票留给 recoverInterrupted 收；该另署名转到渠道、那句还没写进流水的整轮也留给它，这里写不了流水。
export function reconcile(dataDir: string, deviceId: string, ledger: Ledger): void {
  const events = readArchive(dataDir, deviceId);
  const said = new Map<string, AssistantMessage>();
  for (const event of events) if (event.type === 'assistant_message' && !said.has(event.turn_id)) said.set(event.turn_id, event);
  const files = ledger.db.prepare('SELECT path FROM agent_files WHERE turn_id=? ORDER BY rowid');
  const open = ledger.db.prepare("SELECT source,conv FROM turns WHERE id=? AND status='running'");
  const batch = ledger.db.prepare('SELECT * FROM inbound WHERE turn_id=?');
  const owesRelay = (turnId: string) => {
    const turn = open.get(turnId) as { source: TurnSource; conv: string | null } | undefined;
    const relay = turn?.conv && relayOf(ledger, { source: turn.source, bot: botOfConv(ledger.db, turn.conv), batch: batch.all(turnId) as Inbound[] });
    return relay ? relay.via !== 'web' : false;
  };
  ledger.db.transaction(() => {
    // 已入账的不重放：它会把线程的最后一句写回主人那句，后面发布过的回复不会再写一次。
    const known = new Set(ledger.db.prepare('SELECT id FROM inbound').pluck().all());
    ledger.replayUsers(events.filter((event) => event.type === 'user_message').filter((event) => !known.has(event.event_id)));
    const replied = new Set(ledger.db.prepare('SELECT turn_id FROM replies').pluck().all());
    // 前面的一句可能刚把后面的也补上（另署名转的那句），所以缺的还要现查一次。
    for (const event of events) if (event.type === 'assistant_message' && !replied.has(event.turn_id) && !ledger.hasReply(event.turn_id)) {
      const attached = (files.all(event.turn_id) as { path: string }[]).map((f) => f.path);
      const relayed = said.get(relayTurnId(event.turn_id));
      if (!relayed && owesRelay(event.turn_id)) continue;
      ledger.publish(event, dispatchReceipts(ledger, event.turn_id, event.inbound_ids), replyEffects(ledger, event, { inboundIds: event.inbound_ids, files: attached, relayed }));
      if (relayed) ledger.publish(relayed);
    }
  })();
}
