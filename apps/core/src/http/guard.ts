// 看板接口的安全边界：来源、会话、确认令牌各只有这一份判断。查哪几样、先后、回什么状态码，各接口自己定。
import { createHash, randomBytes } from 'node:crypto';
import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { z } from 'zod';
import type { Ledger } from '../ledger/db.ts';
import { BOARD_HOST } from '../pairing.ts';

export { BOARD_HOST };
export const CONFIRM_METHOD = 'session_nonce';
// cookie 只认主机名不认端口：按端口起名，真看板、演示、e2e 同时开也互不顶掉。
export const cookieName = (port: number) => `yuan_session_${port}`;
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export const hostAllowed = (c: Context, port: number) => c.req.header('Host')?.toLowerCase() === `${BOARD_HOST}:${port}`;
export const sameOrigin = (c: Context, port: number) => c.req.header('Origin') === `http://${BOARD_HOST}:${port}`;
/** 带了 Origin 但不是看板自己的；没带不算。 */
export const foreignOrigin = (c: Context, port: number) => c.req.header('Origin') !== undefined && !sameOrigin(c, port);
export const jsonContent = (c: Context) => c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() === 'application/json';

export type BoardSession = { id: string; created_at: string; expires_at: string; last_seen: string | null; revoked_at: string | null };
export const sessionValid = (s: Pick<BoardSession, 'revoked_at' | 'expires_at'> | undefined) => !!s && s.revoked_at === null && Date.parse(s.expires_at) > Date.now();
/** 这次请求带着的有效会话；认到了就刷新 last_seen。 */
export function boardSession(c: Context, db: Ledger['db'], port: number): BoardSession | undefined {
  const token = getCookie(c, cookieName(port)); if (!token) return undefined;
  const found = db.prepare('SELECT id,created_at,expires_at,last_seen,revoked_at FROM board_sessions WHERE token_hash=?').get(sha256(token)) as BoardSession | undefined;
  if (!found || !sessionValid(found)) return undefined;
  const at = new Date().toISOString(); db.prepare('UPDATE board_sessions SET last_seen=? WHERE id=?').run(at, found.id);
  return { ...found, last_seen: at };
}

export const confirmBody = z.object({ confirm_method: z.literal(CONFIRM_METHOD), nonce: z.unknown().optional() });
export type CardNonce = { nonce_hash: string; session_id: string; card_kind: string; card_id: string; action_digest: string; issued_at: string; used_at: string | null; confirm_method: string | null };
type Card = { sessionId: string; kind: string; id: string };

export function issueNonce(db: Ledger['db'], card: Card & { digest: string }): string {
  const nonce = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO card_nonces (nonce_hash,session_id,card_kind,card_id,action_digest,issued_at) VALUES (?,?,?,?,?,?)').run(sha256(nonce), card.sessionId, card.kind, card.id, card.digest, new Date().toISOString());
  return nonce;
}
/** 核销一次。对不上回 undefined 且不动账本；digest 不给时由调用方拿返回的行自己比（对不上令牌也已经用掉）。调用方包事务。 */
export function consumeNonce(db: Ledger['db'], nonce: unknown, card: Card & { digest?: string }, at = new Date().toISOString()): CardNonce | undefined {
  if (typeof nonce !== 'string') return undefined;
  const hash = sha256(nonce);
  const used = db.prepare(`UPDATE card_nonces SET used_at=?,confirm_method=? WHERE nonce_hash=? AND used_at IS NULL AND card_kind=? AND card_id=? AND session_id=?${card.digest === undefined ? '' : ' AND action_digest=?'}`)
    .run(at, CONFIRM_METHOD, hash, card.kind, card.id, card.sessionId, ...(card.digest === undefined ? [] : [card.digest]));
  return used.changes === 1 ? db.prepare('SELECT * FROM card_nonces WHERE nonce_hash=?').get(hash) as CardNonce : undefined;
}
