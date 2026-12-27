import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { z } from 'zod';

export const profile = z.strictObject({
  name: z.string().trim().min(1).max(48).regex(/^[^\p{Cc}\p{Cf}]+$/u).optional(),
  avatar: z.string().max(96000).regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/).optional(),
});
export const confirmation = profile.extend({
  challenge: z.uuid(), greeting: z.string().trim().min(1).max(300),
});
type Row = {
  challenge: string | null; expires: number; name: string | null; avatar: string | null;
  greeting: string | null; verified: number | null;
};
const timeout = 5 * 60_000;
const validity = 24 * 60 * 60_000;

export function initPairing(db: Database.Database, now: () => number) {
  db.exec(`CREATE TABLE IF NOT EXISTS bridge_contacts (
    provider TEXT PRIMARY KEY, challenge TEXT, expires INTEGER NOT NULL,
    name TEXT, avatar TEXT, greeting TEXT, verified INTEGER
  )`);
  const fetch = db.prepare('SELECT * FROM bridge_contacts WHERE provider=?');
  const get = (target: string) => fetch.get(target) as Row | undefined;
  function contact(target: string) {
    const r = get(target);
    if (!r) return { state: 'new' };
    const state = r.expires <= now() ? (r.expires ? 'expired' : 'disconnected') : r.challenge ? 'waiting' : 'verified';
    return { state, expires: r.expires, name: r.name, avatar: r.avatar, greeting: r.greeting, verified: r.verified };
  }
  function start(target: string) {
    db.prepare(`INSERT INTO bridge_contacts(provider,challenge,expires) VALUES(?,?,?)
      ON CONFLICT(provider) DO UPDATE SET challenge=excluded.challenge,expires=excluded.expires`)
      .run(target,randomUUID(),now()+timeout);
  }
  function challenge(target: string) {
    const r = get(target);
    return r && r.expires > now() ? r.challenge : null;
  }
  function confirm(target: string, input: z.input<typeof confirmation>) {
    const data = confirmation.parse(input);
    const at = now();
    const changed = db.prepare(`UPDATE bridge_contacts SET challenge=NULL,expires=?,verified=?,name=?,avatar=?,greeting=?
      WHERE provider=? AND challenge=? AND expires>?`)
      .run(at+validity,at,data.name ?? null,data.avatar ?? null,data.greeting,target,data.challenge,at);
    if (!changed.changes) throw new Error('invalid_or_expired_challenge');
    return { ok: true };
  }
  function edit(target: string, input: z.input<typeof profile>) {
    const data = profile.parse(input);
    return db.prepare(`UPDATE bridge_contacts SET name=coalesce(?,name),avatar=coalesce(?,avatar)
      WHERE provider=? AND challenge IS NULL AND expires>?`)
      .run(data.name ?? null,data.avatar ?? null,target,now()).changes === 1;
  }
  function disconnect(target: string) {
    db.prepare('UPDATE bridge_contacts SET challenge=NULL,expires=0 WHERE provider=?').run(target);
  }
  function check(target: string) {
    // 没开过配对的独立本机 CLI 继续支持原有离线测试。配对开始后，失效必须重新验证。
    const r = get(target);
    if (r && (r.challenge || r.expires <= now())) throw new Error('pairing_required');
  }
  return { contact, start, challenge, confirm, edit, disconnect, check };
}
