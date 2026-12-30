// 对话表的读写。主线不建行；每条对话的线程号是 'thr-' || id，来话、派的活、汇报都顺着它认对话。
import type Database from 'better-sqlite3';
import { MAIN_CONV, type ArchiveEvent } from '@yuan/shared';
import { newId } from '../ledger/ids.ts';
import { isBanzSaid } from '../memory/archive.ts';
import { estimateTokens } from '../memory/inject.ts';

export type ConvRow = { id: string; kind: 'side' | 'agent' | 'bot'; parent_id: string | null; title: string; agent: string | null; cwd: string | null;
  model: string | null; effort: string | null; session_id: string | null; seed: string | null; pinned: number; position: number; created_at: string; archived_at: string | null; bot_id: string | null;
  /** 1：任务栏里添加的任务，标题就是任务名。 */
  task: number };

export const convThread = (id: string): string => `thr-${id}`;
/** 直连对话和它的旁聊由本机 agent 答；别的（主线下的旁聊、bot 的对话和它的旁聊）由元答。 */
export const byYuan = (db: Database.Database, row: ConvRow): boolean => agentRoot(db, row) === undefined;
/** 标题：起了名用名字，没起是主人第一句的开头。 */
export const autoTitle = (text: string): string => text.replace(/\s+/g, ' ').trim().slice(0, 20);
// 开旁聊时带走父对话最近在说的：摘要加最近几轮原话，大约这么多。
const SEED_TOKENS = 1500;

export function getConv(db: Database.Database, id: string): ConvRow | undefined {
  return db.prepare('SELECT * FROM conversations WHERE id=? AND archived_at IS NULL').get(id) as ConvRow | undefined;
}
export function liveConvs(db: Database.Database): ConvRow[] {
  return db.prepare('SELECT * FROM conversations WHERE archived_at IS NULL ORDER BY position, rowid').all() as ConvRow[];
}
/** 直连对话本身，或旁聊挂着的那条直连对话：哪家、哪个文件夹看它。 */
export function agentRoot(db: Database.Database, row: ConvRow): ConvRow | undefined {
  if (row.kind === 'agent') return row;
  const parent = row.parent_id === null || row.parent_id === MAIN_CONV ? undefined : getConv(db, row.parent_id);
  return parent?.kind === 'agent' ? parent : undefined;
}
/** 有没处理来话的对话（主线不算）。 */
export function pendingConvs(db: Database.Database): ConvRow[] {
  return db.prepare('SELECT c.* FROM conversations c WHERE c.archived_at IS NULL AND EXISTS (SELECT 1 FROM inbound i WHERE i.conv=c.id AND i.processed=0) ORDER BY c.rowid').all() as ConvRow[];
}
/** 新的一条排在所有对话最后；bot 的对话钉在上区。 */
export function insertConv(db: Database.Database, o: { kind: ConvRow['kind']; parent: string | null; title?: string; agent?: string; cwd?: string; seed?: string; bot?: string; task?: string; at: string }): ConvRow {
  const id = newId('cnv');
  const { n } = db.prepare('SELECT COALESCE(MAX(position),0)+1 AS n FROM conversations').get() as { n: number };
  db.prepare('INSERT INTO conversations (id,kind,parent_id,title,agent,cwd,seed,bot_id,pinned,position,created_at,task) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, o.kind, o.parent, o.task ?? o.title ?? '', o.agent ?? null, o.cwd ?? null, o.seed ?? null, o.bot ?? null, o.kind === 'bot' ? 1 : 0, n, o.at, o.task === undefined ? 0 : 1);
  return getConv(db, id) as ConvRow;
}
export function setSession(db: Database.Database, id: string, sessionId: string | null): void {
  db.prepare('UPDATE conversations SET session_id=? WHERE id=?').run(sessionId, id);
}
/** 收起这条和它下面还开着的旁聊，返回收起的几条。一次写完再去停在跑的轮：停要等，等的时候不能再开进新的旁聊。同一刻是给恢复认一批用的。 */
export function archiveTree(db: Database.Database, id: string, at: string): string[] {
  return db.prepare('UPDATE conversations SET archived_at=? WHERE (id=? OR parent_id=?) AND archived_at IS NULL RETURNING id').pluck().all(at, id, id) as string[];
}
/** 归档了的，新归档的在前。 */
export function archivedConvs(db: Database.Database): ConvRow[] {
  return db.prepare('SELECT * FROM conversations WHERE archived_at IS NOT NULL ORDER BY archived_at DESC, rowid DESC').all() as ConvRow[];
}
export function getArchived(db: Database.Database, id: string, kind: ConvRow['kind']): ConvRow | undefined {
  return db.prepare('SELECT * FROM conversations WHERE id=? AND kind=? AND archived_at IS NOT NULL').get(id, kind) as ConvRow | undefined;
}
/** 放回原位：连同跟它同一刻归档的旁聊。pinned、position 没动过，回到原来的区和位置。 */
export function restoreRow(db: Database.Database, row: ConvRow): void {
  db.prepare('UPDATE conversations SET archived_at=NULL WHERE id=? OR (parent_id=? AND archived_at=?)').run(row.id, row.id, row.archived_at);
}

/** 这条对话的流水；主线是不带 conv 的那些。 */
export const eventsOf = (events: ArchiveEvent[], conv: string): ArchiveEvent[] =>
  events.filter((e) => (e.conv ?? MAIN_CONV) === conv);

/** 主人和对方最近说的原话，从后往前取到大约 budget 那么多，按先后排。 */
export function recentRounds(events: ArchiveEvent[], other: string, budget: number): string {
  const lines: string[] = []; let used = 0;
  for (const e of [...events].reverse()) {
    if (e.type !== 'user_message' && e.type !== 'assistant_message') continue;
    if (e.type === 'assistant_message' && e.reaction_to !== undefined) continue;
    const line = `${e.type === 'assistant_message' ? other : isBanzSaid(e) ? '主人' : '定时'}：${e.text}`;
    used += estimateTokens(line);
    if (used > budget && lines.length) break;
    lines.unshift(line);
  }
  return lines.join('\n');
}

/** 开旁聊那一刻带走的：父对话的摘要（有的话）加最近几轮原话。之后两边各说各的。 */
export function seedOf(events: ArchiveEvent[], summary: string | null, other: string): string {
  const head = summary ? `之前的摘要：\n${summary}\n\n最近的原话：\n` : '';
  return head + recentRounds(events, other, SEED_TOKENS - estimateTokens(head));
}
