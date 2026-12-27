import type { ChatSysLine, CoreEvent } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { newId } from '../ledger/ids.ts';

/** 看板对话里的灰字：代码记的事，不是元说的话。 */
export function addSys(ledger: Ledger, emit: (e: CoreEvent) => void, text: string, turnId: string | null = null, id = newId('sys')): void {
  const line: ChatSysLine = { id, turn_id: turnId, text, created_at: new Date().toISOString() };
  ledger.db.prepare('INSERT INTO chat_sys(id,turn_id,text,created_at) VALUES(?,?,?,?)').run(line.id, line.turn_id, line.text, line.created_at);
  emit({ type: 'chat.sys', data: line });
}

/** since 到 until（缺省不设上界）之间的灰字（GET /api/messages 只给消息窗口里的）。归档时间带时区，灰字是 UTC，先换成同一种再比。 */
export function listSys(ledger: Ledger, since: string | undefined, until?: string): ChatSysLine[] {
  return ledger.db.prepare('SELECT id,turn_id,text,created_at FROM chat_sys WHERE created_at>=? AND created_at<=? ORDER BY rowid')
    .all(since ? new Date(since).toISOString() : '', until ? new Date(until).toISOString() : '\uffff') as ChatSysLine[];
}

/** 每条回复最后实际发去的渠道。 */
export function sentVia(ledger: Ledger, turnId: string): string | undefined {
  return (ledger.db.prepare('SELECT sent_via FROM deliveries WHERE turn_id=? AND sent_via IS NOT NULL ORDER BY rowid DESC LIMIT 1').get(turnId) as { sent_via: string } | undefined)?.sent_via;
}
