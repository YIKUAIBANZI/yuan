import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { z } from 'zod';
import type { PhoneInvite } from '@yuan/shared';
import { cookieName, sha256 } from '../http/guard.ts';
import type { Ledger } from '../ledger/db.ts';
import { newId } from '../ledger/ids.ts';
import { BOARD_HOST, PAIR_CODE_TTL_MS } from '../pairing.ts';
import type { BlobStore } from '../secrets.ts';
import { newSecret } from './channel.ts';
import type { Room } from './room.ts';
import { tunnel } from './tunnel.ts';

/** 手机一直在用就一直有效：每次连上往后续。 */
const PHONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const kept = z.object({ secret: z.string(), token: z.string() });
const asking = z.object({ pair: z.object({ name: z.string().trim().min(1).max(40) }) });
const account = (id: string) => `phone-${id}`;

function computerName(): string {
  try { return execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).trim(); }
  catch { return hostname(); }
}

/** 连着这台 Mac 的手机：一部一个房间、一把密钥、一条看板会话。撤销走设备页，和浏览器一样。 */
export class Phones {
  private readonly rooms = new Map<string, Room>();
  private stopped = false;
  private invite: Room | undefined; private inviteTimer: NodeJS.Timeout | undefined;
  private readonly o: { relay: string; key: () => Promise<string | undefined>; ledger: Ledger; secrets: BlobStore; port: () => number; changed: () => void; log: (text: string) => void; retryMs?: number };
  constructor(o: Phones['o']) { this.o = o; }

  async start(): Promise<void> {
    const { db } = this.o.ledger;
    const now = new Date().toISOString();
    for (const { id } of db.prepare('SELECT id FROM board_sessions WHERE phone=1 AND (revoked_at IS NOT NULL OR expires_at<=?)').all(now) as { id: string }[]) await this.forget(id);
    for (const { id } of db.prepare('SELECT id FROM board_sessions WHERE phone=1').all() as { id: string }[]) {
      const blob = await this.o.secrets.get(account(id));
      if (blob) await this.serve(id, kept.parse(JSON.parse(blob)));
    }
  }
  stop(): void { this.stopped = true; this.endInvite(); for (const room of this.rooms.values()) room.close(); this.rooms.clear(); }

  /** 出一张二维码：五分钟内扫有效，扫成一部就作废。 */
  async pair(): Promise<PhoneInvite> {
    // 房间靠 undici 的 WebSocket，没开手机这项的不加载。
    const { openRoom } = await import('./room.ts');
    this.endInvite();
    const secret = newSecret();
    // 房间还要留几秒把回答送到，这几秒里再来扫的不认。
    let taken = false;
    const room = this.invite = openRoom({ ...await this.relay(), secret, guest: (peer) => ({
      left: () => {},
      receive: (message) => {
        const { pair } = asking.parse(message);
        if (taken) { peer.drop(); return; }
        taken = true;
        void this.admit(pair.name).then((given) => { peer.send({ paired: { secret: given.toString('base64url'), name: computerName() } }); this.o.changed(); setTimeout(() => { if (this.invite === room) this.endInvite(); }, 5000).unref(); })
          .catch((error: unknown) => { taken = false; this.o.log(`手机没配上：${error instanceof Error ? error.message : String(error)}`); peer.drop(); });
      },
    }) });
    try { await room.ready; } catch (error) { if (this.invite === room) this.endInvite(); throw error; }
    this.inviteTimer = setTimeout(() => this.endInvite(), PAIR_CODE_TTL_MS); this.inviteTimer.unref();
    return { link: `yuan://pair?r=${encodeURIComponent(this.o.relay)}#${secret.toString('base64url')}`, expires_at: new Date(Date.now() + PAIR_CODE_TTL_MS).toISOString() };
  }
  private endInvite(): void { clearTimeout(this.inviteTimer); this.invite?.close(); this.invite = undefined; }

  private async relay(): Promise<{ relay: string; key: string; retryMs?: number }> {
    const key = await this.o.key();
    if (!key) throw new Error('还没存中继口令：在终端运行 yuan secret set relay-key');
    return { relay: this.o.relay, key, ...(this.o.retryMs !== undefined && { retryMs: this.o.retryMs }) };
  }
  private async admit(name: string): Promise<Buffer> {
    const id = newId('bss'); const secret = newSecret(); const token = randomBytes(32).toString('base64url'); const now = Date.now();
    // 先存密钥再记会话：反过来断在中间，会留下一条谁都连不上的会话。
    await this.o.secrets.set(account(id), JSON.stringify({ secret: secret.toString('base64url'), token }));
    this.o.ledger.db.prepare('INSERT INTO board_sessions (id,token_hash,created_at,expires_at,label,phone) VALUES (?,?,?,?,?,1)').run(id, sha256(token), new Date(now).toISOString(), new Date(now + PHONE_TTL_MS).toISOString(), name);
    await this.serve(id, { secret: secret.toString('base64url'), token });
    return secret;
  }
  private async serve(id: string, { secret, token }: z.infer<typeof kept>): Promise<void> {
    const { openRoom } = await import('./room.ts');
    const relay = await this.relay();
    // 加载、读口令的工夫里 core 停了：这时再开房间没人关，会一直重连、进程退不掉。
    if (this.stopped) return;
    this.rooms.set(id, openRoom({ ...relay, secret: Buffer.from(secret, 'base64url'), guest: (peer) => {
      this.o.ledger.db.prepare('UPDATE board_sessions SET expires_at=? WHERE id=? AND revoked_at IS NULL').run(new Date(Date.now() + PHONE_TTL_MS).toISOString(), id);
      return tunnel(peer, { base: `http://${BOARD_HOST}:${this.o.port()}`, cookie: `${cookieName(this.o.port())}=${token}`,
        rejected: () => this.revoked(id) });
    } }));
  }
  /** 撤了或过期了：当场断开、删密钥。别的会话（浏览器）不归这里管。 */
  revoked(id: string): void {
    if (this.rooms.has(id)) void this.forget(id).catch((error: unknown) => this.o.log(`手机的密钥没删掉：${String(error)}`));
  }
  private async forget(id: string): Promise<void> {
    this.o.ledger.db.prepare('UPDATE board_sessions SET phone=0 WHERE id=?').run(id);
    const room = this.rooms.get(id); this.rooms.delete(id);
    // 手机自己解除配对时，让「撤好了」这句回答先送到。
    setTimeout(() => room?.close(), 500).unref();
    await this.o.secrets.delete(account(id));
  }
}
