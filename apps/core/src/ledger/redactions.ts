import type { RedactionHit } from '@yuan/shared/memory';
import type { Ledger } from './db.ts';

export function recordRedactions(ledger: Ledger, eventId: string, source: string, hits: RedactionHit[], at = new Date().toISOString()): void {
  ledger.db.transaction(() => {
    const insert = ledger.db.prepare('INSERT INTO redactions(event_id,source,kind,length,tail_hash,at) VALUES(?,?,?,?,?,?)');
    for (const hit of hits) insert.run(eventId, source, hit.kind, hit.length, hit.tailHash, at);
  })();
}
