// 真账本、真流水、真 forget：预览、看板确认、执行，和看板走的是同一串导出函数。
import { createHash } from 'node:crypto';
import { computeForgetScope, forgetDigest, getForgetProposal, normalizeTerms, type ForgetConfirmation, type ForgetProposal } from '../../src/memory/forget.ts';
import { newId } from '../../src/ledger/ids.ts';
import type { MemoryWriter } from '../../src/memory/writer.ts';
import { memoryFixture } from '../memory-fixture.ts';
import { present } from '../helpers.ts';

export function forgetRig() {
  const f = memoryFixture(); f.writer.ensureMemoryRepo();
  const heard = (text: string) => { const u = f.writer.user(text); f.ledger.recordUser(u); f.ledger.db.prepare('UPDATE inbound SET processed=1 WHERE id=?').run(u.event_id); return u; };
  const confirmed = (terms: string[]): { confirmation: ForgetConfirmation; proposal: ForgetProposal } => {
    const id = newId('fgp'); const t = normalizeTerms(terms); const at = new Date().toISOString();
    const scope = computeForgetScope(f.dataDir, f.ledger, t, null); const digest = forgetDigest(t, scope);
    const nonce = createHash('sha256').update(id).digest('hex');
    f.ledger.db.prepare("INSERT INTO forget_proposals(id,turn_id,terms_json,scope_json,digest,status,created_at) VALUES(?,?,?,?,?,'pending',?)").run(id, 'turn-forget', JSON.stringify(t), JSON.stringify(scope), digest, at);
    f.ledger.db.prepare("INSERT OR IGNORE INTO board_sessions(id,token_hash,created_at,expires_at) VALUES('s','t',?,'2099-01-01')").run(at);
    f.ledger.db.prepare("INSERT INTO card_nonces(nonce_hash,session_id,card_kind,card_id,action_digest,issued_at,used_at,confirm_method) VALUES(?,'s','forget',?,?,?,?,'session_nonce')").run(nonce, id, digest, at, at);
    return { confirmation: present(f.ledger.db.prepare('SELECT * FROM card_nonces WHERE nonce_hash=?').get(nonce)) as ForgetConfirmation, proposal: present(getForgetProposal(f.ledger, id)) };
  };
  const forget = (terms: string[], writer: MemoryWriter = f.writer) => { const c = confirmed(terms); return writer.forgetExecute(c.confirmation, c.proposal); };
  return { ...f, heard, confirmed, forget };
}
/** 让账本里某一步抛错，像磁盘满、检查点忙那样；返回撤掉它的函数。 */
export function breakLedger(db: import('better-sqlite3').Database, when: string): () => void {
  db.exec(`CREATE TRIGGER prop_break BEFORE ${when} BEGIN SELECT RAISE(ABORT,'injected'); END`);
  return () => db.exec('DROP TRIGGER prop_break');
}
