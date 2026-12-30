import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { isVia, type AssistantMessage, type UserMessage, type Via } from '@yuan/shared';
import { newId } from './ids.ts';

// 老账本里还有 unknown_ticket 行（只读展示）；新回复只记派单回执。
export type StoredReplyNote = { kind: 'dispatch_receipt'; ticket_ref: string };

export type Inbound = { id: string; source: string; thread_id: string | null; ticket_id: string | null; body: string; processed: number; created_at: string;
  via: string; turn_id: string | null; schedule_name: string | null; episode_id: string | null; conv?: string | null };
export type EffectInput = { op: string; kind: string; payload: unknown };
export class Ledger {
  readonly db: Database.Database;
  /** 账本和流水在同一个数据目录：只读账本的地方偶尔要按 event_id 查一句话。 */
  readonly dataDir: string;
  // beforeMigrate：已有账本要升级时先调用（core 用它做迁移前备份）；它抛错就不迁移，启动失败要大声。
  constructor(dataDir: string, options: { beforeMigrate?: (db: Database.Database, fromVersion: number) => void } = {}) {
    this.dataDir = dataDir;
    this.db = new Database(join(dataDir, 'ledger.db'));
    try {
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('synchronous = FULL');
      const migrations = fileURLToPath(new URL('../../migrations/', import.meta.url));
      const files = readdirSync(migrations).filter((f) => /^\d+.*\.sql$/.test(f)).sort();
      const current = Number(this.db.pragma('user_version', { simple: true }));
      // 全新账本（版本 0）没有可备份的内容；只有已有数据要升级时才备份。
      if (current > 0 && files.some(f => Number.parseInt(f, 10) > current)) options.beforeMigrate?.(this.db, current);
      for (const file of files) {
        const version = Number.parseInt(file, 10);
        if (version <= Number(this.db.pragma('user_version', { simple: true }))) continue;
        this.db.transaction(() => {
          this.db.exec(readFileSync(join(migrations, file), 'utf8'));
          this.db.pragma(`user_version = ${version}`);
        })();
      }
    } catch (error) { this.db.close(); throw error; }
  }
  /** 只往前走：重启补一句早先的话，不把线程的最后一句拨回去。同一毫秒的按编号排。 */
  private touchThread(event: UserMessage | AssistantMessage): void {
    this.db.prepare("INSERT INTO threads(id,status,last_event_id,updated_at) VALUES(?,'open',?,?) ON CONFLICT(id) DO UPDATE SET last_event_id=excluded.last_event_id,updated_at=excluded.updated_at WHERE (excluded.updated_at,excluded.last_event_id)>=(threads.updated_at,coalesce(threads.last_event_id,''))").run(event.thread_id,event.event_id,event.recorded_at);
  }
  recordUser(event: UserMessage): void {
    this.touchThread(event);
    this.addInbound(event);
  }
  /** 把流水里的来话整份对一遍，结果和逐条 recordUser 一样：线程只剩最后一句说了算，账本里已有的来话重写也是空操作，都不必真写。 */
  replayUsers(events: readonly UserMessage[]): void {
    const last = new Map<string, UserMessage>();
    for (const event of events) last.set(event.thread_id, event);
    for (const event of last.values()) this.touchThread(event);
    const known = new Set(this.db.prepare('SELECT id FROM inbound').pluck().all());
    for (const event of events) if (!known.has(event.event_id)) this.addInbound(event);
  }
  private addInbound(event: UserMessage): void {
    const channel = event.channel ?? '';
    const schedule = channel.startsWith('schedule:') ? channel.slice('schedule:'.length) : null;
    this.db.prepare('INSERT OR IGNORE INTO inbound (id, source, thread_id, body, created_at, via, schedule_name, platform_msg_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(event.event_id, schedule === null ? 'chat' : 'schedule', event.thread_id, event.text, event.recorded_at, isVia(channel) ? channel : 'web', schedule, event.platform_msg_id ?? null);
  }
  /** 主动消息发往哪：主人在设置里排过渠道先后的，发他排第一的（没连着时发送那头换下一个）；没排过发他最近说话的渠道。 */
  lastVia(): Via {
    const order = this.db.prepare("SELECT value FROM settings WHERE key='channels.order'").get() as { value: string } | undefined;
    const first = order ? (JSON.parse(order.value) as string[])[0] : undefined;
    return isVia(first) ? first : this.spokeVia();
  }
  /** Banz 最近在哪个渠道说的话。 */
  spokeVia(): Via {
    const row = this.db.prepare("SELECT via FROM inbound WHERE source='chat' AND conv IS NULL ORDER BY rowid DESC LIMIT 1").get() as { via: string } | undefined;
    return isVia(row?.via) ? row.via : 'web';
  }
  enqueue(effects: EffectInput[]): void {
    const insert = this.db.prepare('INSERT OR IGNORE INTO effects (id,op_id,kind,payload,status,next_at,created_at) VALUES (?,?,?,?,?,?,?)');
    for (const e of effects) insert.run(newId('eff'), e.op, e.kind, JSON.stringify(e.payload), 'pending', new Date(0).toISOString(), new Date().toISOString());
  }
  /** 主线没处理的来话；别的对话的各自取（pendingIn）。 */
  pending(): Inbound[] {
    return this.db.prepare('SELECT * FROM inbound WHERE processed = 0 AND conv IS NULL ORDER BY rowid').all() as Inbound[];
  }
  pendingIn(conv: string): Inbound[] {
    return this.db.prepare('SELECT * FROM inbound WHERE processed = 0 AND conv = ? ORDER BY rowid').all(conv) as Inbound[];
  }
  hasReply(turnId: string): boolean {
    return this.db.prepare('SELECT 1 FROM replies WHERE turn_id = ?').get(turnId) !== undefined;
  }
  publish(event: AssistantMessage, notes: StoredReplyNote[] = [], effects: EffectInput[] = []): void {
    this.db.transaction(() => {
      this.touchThread(event);
      this.enqueue(effects);
      this.db.prepare('INSERT OR IGNORE INTO replies (turn_id, inbound_id, published_at) VALUES (?, ?, ?)')
        .run(event.turn_id, event.inbound_ids[0], event.recorded_at);
      const note = this.db.prepare('INSERT OR IGNORE INTO reply_notes (turn_id,kind,ticket_ref,created_at) VALUES (?,?,?,?)');
      for (const n of notes) note.run(event.turn_id, n.kind, n.ticket_ref, event.recorded_at);
      const mark = this.db.prepare('UPDATE inbound SET processed = 1 WHERE id = ?');
      for (const id of event.inbound_ids) mark.run(id);
    })();
  }
  close(): void { this.db.close(); }
}
