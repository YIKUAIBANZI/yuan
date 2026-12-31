import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { Rating } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { recordAttention, ticketEpisode, turnEpisode } from '../episodes/episodes.ts';

// 反馈信号（B20）：只在代码里主人真做了什么的那一处记；工人输出、网页、大脑自报都不走这里。

export type Signal = 'accept' | 'reject' | 'correct' | 'edit' | 'restate' | 'ignore' | 'reopen' | 'veto' | 'praise' | 'cancel' | 'missed' | 'resume' | 'defer';
export type TargetKind = 'reply' | 'result' | 'skill' | 'taste' | 'proposal' | 'ticket' | 'interrupt' | 'wait';

/** 沉默接受看的负面信号：期间有一条就不算接受。 */
export const NEGATIVE: Signal[] = ['reject', 'cancel', 'veto', 'reopen', 'edit'];

// 存旧内容只为算改了几行；再大的文件只记字节数变化。
const TEXT_SNAPSHOT_MAX = 256 * 1024;

// 编号不回收：批注、按钮是删了重记，SQLite 会把删掉的最大编号再发一次；夜里改技能只记「看到几号」，发回看过的号就再也轮不到。
const NEXT_ID = "(SELECT MAX(COALESCE((SELECT MAX(id) FROM feedback),0),COALESCE((SELECT MAX(to_seq) FROM dream_runs WHERE job='improve'),0))+1)";

export function signal(ledger: Ledger, s: { episodeId?: string | null; targetKind: TargetKind; targetId: string; signal: Signal; detail?: string; at?: string }): number {
  return Number(ledger.db.prepare(`INSERT INTO feedback (id,episode_id,target_kind,target_id,signal,detail,at) VALUES (${NEXT_ID},?,?,?,?,?,?)`)
    .run(s.episodeId ?? null, s.targetKind, s.targetId, s.signal, s.detail ?? null, s.at ?? new Date().toISOString()).lastInsertRowid);
}

export const ticketSignal = (ledger: Ledger, ticketId: string, targetKind: 'result' | 'ticket', s: Signal, detail?: string) =>
  signal(ledger, { episodeId: ticketEpisode(ledger, ticketId), targetKind, targetId: ticketId, signal: s, ...(detail !== undefined && { detail }) });

/** 汇报和代码直接回的话没有 turns 行，按来话认。 */
function targetExists(ledger: Ledger, kind: 'reply' | 'result', id: string): boolean {
  return kind === 'result'
    ? ledger.db.prepare('SELECT 1 FROM tickets WHERE id=?').get(id) !== undefined
    : ledger.db.prepare('SELECT 1 FROM turns WHERE id=? UNION ALL SELECT 1 FROM inbound WHERE id=?').get(id, id.replace(/^turn-/, '')) !== undefined;
}

/** 👍 / 👎：同一对象只留按钮最后一次的状态，null 是收回。对象不存在回 false。 */
export function rate(ledger: Ledger, kind: 'reply' | 'result', targetId: string, rating: Rating | null): boolean {
  if (!targetExists(ledger, kind, targetId)) return false;
  const episodeId = kind === 'reply' ? turnEpisode(ledger, targetId) : ticketEpisode(ledger, targetId);
  ledger.db.transaction(() => {
    ledger.db.prepare("DELETE FROM feedback WHERE target_kind=? AND target_id=? AND detail='button'").run(kind, targetId);
    if (rating) signal(ledger, { episodeId, targetKind: kind, targetId, signal: rating, detail: 'button' });
    recordAttention(ledger, { episodeId, kind: 'confirm', units: 1, via: 'web', ref: targetId });
  })();
  return true;
}

export function rating(ledger: Ledger, kind: 'reply' | 'result', targetId: string): Rating | undefined {
  const row = ledger.db.prepare("SELECT signal FROM feedback WHERE target_kind=? AND target_id=? AND detail='button' ORDER BY id DESC LIMIT 1").get(kind, targetId) as { signal: Rating } | undefined;
  return row?.signal;
}

/** 票到 done 之后主人又要它接着做：点名时票会重开，没点名时账本拒；两种情况这个反应本身都是信号。 */
export function reopenIfDone(ledger: Ledger, ticketId: string): void {
  const t = ledger.db.prepare('SELECT status,outcome FROM tickets WHERE id=?').get(ticketId) as { status: string; outcome: string | null } | undefined;
  if (t?.status === 'ended' && t.outcome === 'done') ticketSignal(ledger, ticketId, 'ticket', 'reopen');
}

type Mark = { sha256: string; size: number; text: string | null };

function mark(path: string): Mark {
  const buf = readFileSync(path);
  const text = buf.length <= TEXT_SNAPSHOT_MAX && !buf.includes(0) && Buffer.from(buf.toString('utf8'), 'utf8').equals(buf) ? buf.toString('utf8') : null;
  return { sha256: createHash('sha256').update(buf).digest('hex'), size: buf.length, text };
}

function saveMark(ledger: Ledger, fileId: string, m: Mark): void {
  ledger.db.prepare('UPDATE agent_files SET sha256=?,size=? WHERE id=?').run(m.sha256, m.size, fileId);
  if (m.text === null) ledger.db.prepare('DELETE FROM agent_file_text WHERE file_id=?').run(fileId);
  else ledger.db.prepare('INSERT OR REPLACE INTO agent_file_text (file_id,body) VALUES (?,?)').run(fileId, m.text);
}

/** 元写进产出库的那一刻记下哈希和内容，之后好认主人改没改。 */
export function markFile(ledger: Ledger, fileId: string, path: string): void {
  saveMark(ledger, fileId, mark(path));
}

// 按行计数比对：移动的行不算改动，够当「改了多少」的摘要。
function lineDiff(before: string, after: string): string {
  const left = new Map<string, number>();
  for (const line of before.split('\n')) left.set(line, (left.get(line) ?? 0) + 1);
  let added = 0;
  for (const line of after.split('\n')) {
    const n = left.get(line) ?? 0;
    if (n > 0) left.set(line, n - 1); else added++;
  }
  const removed = [...left.values()].reduce((a, b) => a + b, 0);
  return `加 ${added} 行，删 ${removed} 行`;
}

/** 每小时一拍：哈希变了的产物记一条 edit，再把哈希换成新的，同一次改动只记一次。文件没了不算。 */
export function scanEdits(ledger: Ledger, at = new Date().toISOString()): number {
  // 同一个路径元可能写过几回，各有一行；只拿最新那行比，不然元自己重写也会被当成主人改的。
  const rows = ledger.db.prepare(`SELECT f.id,f.path,f.size,f.sha256,f.turn_id,f.ticket_id,x.body FROM agent_files f LEFT JOIN agent_file_text x ON x.file_id=f.id
    WHERE f.sha256 IS NOT NULL AND f.rowid=(SELECT MAX(rowid) FROM agent_files WHERE path=f.path)`)
    .all() as { id: string; path: string; size: number; sha256: string; turn_id: string | null; ticket_id: string | null; body: string | null }[];
  let n = 0;
  for (const f of rows) {
    if (!existsSync(f.path)) continue;
    const now = mark(f.path);
    if (now.sha256 === f.sha256) continue;
    const detail = f.body !== null && now.text !== null ? lineDiff(f.body, now.text) : `${f.size} → ${now.size} 字节`;
    const episodeId = f.ticket_id ? ticketEpisode(ledger, f.ticket_id) : turnEpisode(ledger, f.turn_id);
    ledger.db.transaction(() => {
      signal(ledger, { episodeId, targetKind: 'result', targetId: f.id, signal: 'edit', detail, at });
      saveMark(ledger, f.id, now);
    })();
    n++;
  }
  return n;
}
