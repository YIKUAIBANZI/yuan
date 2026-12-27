import { relative } from 'node:path';
import { MAIN_CONV, withoutAbout } from '@yuan/shared';
import type Database from 'better-sqlite3';
import type { Ledger } from '../ledger/db.ts';
import { archiveFiles, inChat, isConversationEvent } from './archive.ts';

export type Found = { event_id: string; conv: string; actor: string; type: string; at: string; about: string; text: string };

// 流水没变时连表都不用读。
const synced = new WeakMap<Database.Database, string>();

/** 把索引补到和流水一致。启动时、每次搜之前跑；平时只插新长出来的几行。 */
export function syncArchiveIndex(ledger: Ledger): void {
  const { db, dataDir } = ledger;
  const files = archiveFiles(dataDir).map((f) => ({ ...f, file: relative(dataDir, f.file) }));
  const stamp = files.map((f) => `${f.file}\0${f.key}`).join('\n');
  if (synced.get(db) === stamp) return;
  db.transaction(() => {
    const known = new Map((db.prepare('SELECT file,inode,lines,last FROM archive_index_files').all() as { file: string; inode: string; lines: number; last: string }[]).map((r) => [r.file, r]));
    const drop = db.prepare('DELETE FROM archive_index WHERE file=?');
    const add = db.prepare('INSERT INTO archive_index (file,event_id,conv,actor,type,at,ms,shown,about,text) VALUES (?,?,?,?,?,?,?,?,?,?)');
    const mark = db.prepare('INSERT INTO archive_index_files (file,inode,lines,last) VALUES (?,?,?,?) ON CONFLICT(file) DO UPDATE SET inode=excluded.inode,lines=excluded.lines,last=excluded.last');
    for (const { file, key, lines } of files) {
      const inode = key.slice(0, key.indexOf(':'));
      const prior = known.get(file);
      known.delete(file);
      const grown = prior !== undefined && prior.inode === inode && lines.length >= prior.lines && (prior.lines === 0 || lines[prior.lines - 1]?.event_id === prior.last);
      if (grown && lines.length === prior.lines) continue;
      if (prior && !grown) drop.run(file);
      for (const e of grown ? lines.slice(prior.lines) : lines) {
        if (!isConversationEvent(e)) continue;
        // 点在话上的表情不算聊过的话。
        const shown = inChat(e) && !(e.type === 'assistant_message' && e.reaction_to !== undefined);
        add.run(file, e.event_id, e.conv ?? MAIN_CONV, e.actor, e.type, e.occurred_at, Date.parse(e.occurred_at) || 0, shown ? 1 : 0,
          e.type === 'user_message' && e.about ? e.text.slice(0, e.text.length - withoutAbout(e.text, e.about).length) : '', e.text);
      }
      mark.run(file, inode, lines.length, lines.at(-1)?.event_id ?? '');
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

/** 搜索结果里那一小段，最多 60 字：左栏只画两行，命中的词前面最多留 10 个字，不然会被截掉。 */
export function excerpt(text: string, query: string): string {
  const found = text.toLowerCase().indexOf(query.toLowerCase());
  const at = [...text.slice(0, Math.max(0, found))].length;
  return at <= 10 ? [...text].slice(0, 60).join('') : `…${[...text].slice(at - 10, at + 49).join('')}`;
}

/** 从 text 里截一段，命中在里面：前面留 before 个字，一共最多 size 个。 */
export function around(text: string, query: string, before: number, size: number): string {
  const chars = [...text];
  const found = text.toLowerCase().indexOf(query.toLowerCase());
  const position = found < 0 ? 0 : [...text.slice(0, found)].length;
  const start = Math.max(0, Math.min(position - before, chars.length - size));
  return chars.slice(start, start + size).join('');
}
