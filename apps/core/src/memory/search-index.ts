import { createHash } from 'node:crypto';
import { relative } from 'node:path';
import { slashed } from '../platform/paths.ts';
import { MAIN_CONV, withoutAbout } from '@yuan/shared';
import type Database from 'better-sqlite3';
import type { Ledger } from '../ledger/db.ts';
import { archiveFiles, inChat, isConversationEvent, type ReadableArchiveLine } from './archive.ts';

export type Found = { event_id: string; conv: string; actor: string; type: string; at: string; about: string; text: string };

// 流水没变时连表都不用读。
const synced = new WeakMap<Database.Database, string>();

const digest = (lines: readonly ReadableArchiveLine[]) => createHash('sha256').update(JSON.stringify(lines)).digest('hex');

/** 把索引补到和流水一致。启动时、每次搜之前跑；平时只插新长出来的几行。 */
export function syncArchiveIndex(ledger: Ledger): void {
  const { db, dataDir } = ledger;
  const files = archiveFiles(dataDir).map((f) => ({ ...f, file: slashed(relative(dataDir, f.file)) }));
  const stamp = files.map((f) => `${f.file}\0${f.key}`).join('\n');
  if (synced.get(db) === stamp) return;
  db.transaction(() => {
    const known = new Map((db.prepare('SELECT file,inode,lines,last FROM archive_index_files').all() as { file: string; inode: string; lines: number; last: string }[]).map((r) => [r.file, r]));
    const drop = db.prepare('DELETE FROM archive_index WHERE file=?');
    const add = db.prepare('INSERT INTO archive_index (file,event_id,conv,actor,type,at,ms,shown,about,text) VALUES (?,?,?,?,?,?,?,?,?,?)');
    const mark = db.prepare('INSERT INTO archive_index_files (file,inode,lines,last) VALUES (?,?,?,?) ON CONFLICT(file) DO UPDATE SET inode=excluded.inode,lines=excluded.lines,last=excluded.last');
    for (const { file, key, lines } of files) {
      const prior = known.get(file);
      known.delete(file);
      if (prior?.inode === key) continue;
      // 文件动过：收过的那几行一字没变才算只是往后追加；就地改了哪一行，行数和末行都看不出来。
      const grown = prior !== undefined && digest(lines.slice(0, prior.lines)) === prior.last;
      if (prior && !grown) drop.run(file);
      for (const e of grown ? lines.slice(prior.lines) : lines) {
        if (!isConversationEvent(e)) continue;
        // 点在话上的表情不算聊过的话。
        const shown = inChat(e) && !(e.type === 'assistant_message' && e.reaction_to !== undefined);
        add.run(file, e.event_id, e.conv ?? MAIN_CONV, e.actor, e.type, e.occurred_at, Date.parse(e.occurred_at) || 0, shown ? 1 : 0,
          e.type === 'user_message' && e.about ? e.text.slice(0, e.text.length - withoutAbout(e.text, e.about).length) : '', e.text);
      }
      mark.run(file, key, lines.length, digest(lines));
    }
    const gone = db.prepare('DELETE FROM archive_index_files WHERE file=?');
    for (const file of known.keys()) { drop.run(file); gone.run(file); }
  })();
  synced.set(db, stamp);
}

/** 整个清空；rebuild 把旧的索引段全扔掉。 */
export function clearArchiveIndex(db: Database.Database): void {
  db.transaction(() => {
    db.prepare('DELETE FROM archive_index').run();
    db.prepare('DELETE FROM archive_index_files').run();
    db.prepare("INSERT INTO archive_fts(archive_fts) VALUES ('rebuild')").run();
  })();
  synced.delete(db);
}

/** 按字面找，不分大小写，新的在前。shown 只找聊天栏里看得见的。 */
export function searchArchive(ledger: Ledger, query: string, limit: number, options: { shown?: boolean } = {}): Found[] {
  syncArchiveIndex(ledger);
  // trigram 至少要三个字才查得到；更短的词（中文多是两个字）逐行比。
  const short = [...query].length < 3;
  const where = short ? "i.text LIKE ? ESCAPE '\\'" : 'i.id IN (SELECT rowid FROM archive_fts WHERE archive_fts MATCH ?)';
  const value = short ? `%${query.replace(/[\\%_]/g, '\\$&')}%` : `"${query.replaceAll('"', '""')}"`;
  return ledger.db.prepare(`SELECT i.event_id,i.conv,i.actor,i.type,i.at,i.about,i.text FROM archive_index i WHERE ${where}${options.shown ? ' AND i.shown=1' : ''} ORDER BY i.ms DESC,i.event_id DESC LIMIT ?`)
    .all(value, limit) as Found[];
}

/** 命中的词是第几个字；没有给 -1。有的字母转小写会变长（İ 变两个），小写串里的位置不能直接拿来切原文。 */
function hitAt(text: string, chars: string[], query: string): number {
  const found = text.toLowerCase().indexOf(query.toLowerCase());
  let at = 0;
  for (let n = 0; n < found; at++) n += (chars[at] as string).toLowerCase().length;
  return found < 0 ? -1 : at;
}

/** 搜索结果里那一小段，最多 60 字：左栏只画两行，命中的词前面最多留 10 个字，不然会被截掉。 */
export function excerpt(text: string, query: string): string {
  const chars = [...text];
  const at = hitAt(text, chars, query);
  return at <= 10 ? chars.slice(0, 60).join('') : `…${chars.slice(at - 10, at + 49).join('')}`;
}
