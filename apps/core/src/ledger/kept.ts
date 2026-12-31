// 做完的票重开前，把那一版留下来：收下过的文件复制一份只读的，带仓库的记分支当时的提交。
import { createHash } from 'node:crypto';
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Ticket } from '@yuan/shared';
import { plainTaskDir } from '../workers/task-dir.ts';
import { branchTip } from '../workers/worktree.ts';
import { ticketBranch } from './assignments.ts';
import type { Ledger } from './db.ts';

export const keptRoot = (dataDir: string): string => join(dataDir, 'workspace', 'kept');
export const keptDir = (dataDir: string, ticketId: string): string => join(keptRoot(dataDir), ticketId);

/** 复制一个文件到固定位置，设成只读。 */
export function keepFile(from: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  // 上次复制到一半没成的那份是只读的，直接覆盖会被拒。
  rmSync(to, { force: true });
  copyFileSync(from, to, constants.COPYFILE_FICLONE);
  chmodSync(to, 0o444);
}

export const fileSha = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
/** 别的票借用的文件：按内容留一份，同样的内容只留一次。 */
export function keepRef(dataDir: string, ticketId: string, from: string): { path: string; sha256: string } {
  const sha256 = fileSha(from);
  const path = join(keptDir(dataDir, ticketId), `ref-${sha256.slice(0, 8)}`, basename(from));
  if (!existsSync(path)) keepFile(from, path);
  return { path, sha256 };
}

type KeptFile = { rel: string; path: string };
export type TicketVersion = { n: number; accepted_at: string | null; saved_at: string; files: string[]; commit?: string };

export const isFile = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;

/** 重开前留一版；和重开在同一个事务里调用。 */
export function saveVersion(ledger: Ledger, ticket: Ticket): void {
  const { db, dataDir } = ledger;
  const n = db.prepare('SELECT COALESCE(MAX(n),0)+1 FROM ticket_versions WHERE ticket_id=?').pluck().get(ticket.id) as number;
  const { repo } = JSON.parse(ticket.mandate) as { repo?: string | null };
  const branch = repo ? ticketBranch(ledger, ticket.id) : undefined;
  const handed = ticket.accepted_at === null || plainTaskDir(ticket.mandate) === null ? []
    : db.prepare('SELECT rel_path AS rel,path FROM agent_files WHERE ticket_id=? AND rel_path IS NOT NULL ORDER BY rel_path').all(ticket.id) as KeptFile[];
  const files = handed.filter((f) => isFile(f.path)).map(({ rel, path }) => {
    const to = join(keptDir(dataDir, ticket.id), `v${n}`, rel);
    keepFile(path, to);
    return { rel, path: to };
  });
  db.prepare('INSERT INTO ticket_versions (ticket_id,n,accepted_at,accepted_session,saved_at,files,commit_sha) VALUES (?,?,?,?,?,?,?)')
    .run(ticket.id, n, ticket.accepted_at, ticket.accepted_session, new Date().toISOString(), JSON.stringify(files), repo && branch !== undefined ? branchTip(repo, branch) : null);
}

function versionRows(ledger: Ledger, ticketId: string) {
  const rows = ledger.db.prepare('SELECT n,accepted_at,saved_at,files,commit_sha FROM ticket_versions WHERE ticket_id=? ORDER BY n').all(ticketId) as { n: number; accepted_at: string | null; saved_at: string; files: string; commit_sha: string | null }[];
  return rows.map((r) => {
    // 忘记会把这一列擦得不成数组，副本也可能删了：只认还在的。
    const files = JSON.parse(r.files) as unknown;
    return { ...r, files: Array.isArray(files) ? (files as KeptFile[]).filter((f) => existsSync(f.path)) : [] };
  });
}
export const ticketVersions = (ledger: Ledger, ticketId: string): TicketVersion[] => versionRows(ledger, ticketId)
  .map(({ n, accepted_at, saved_at, files, commit_sha }) => ({ n, accepted_at, saved_at, files: files.map((f) => f.path), ...(commit_sha !== null && { commit: commit_sha }) }));

/** 不带仓库的票交过文件、现在一个都不在磁盘上：返回说给主人听的原因。还有在的、没交过文件的返回 undefined。 */
export function filesGone(ledger: Ledger, ticket: Ticket): string | undefined {
  const dir = plainTaskDir(ticket.mandate);
  if (dir === null) return undefined;
  const files = ledger.db.prepare('SELECT rel_path AS rel,path FROM agent_files WHERE ticket_id=? AND rel_path IS NOT NULL AND archived_at IS NULL ORDER BY rel_path').all(ticket.id) as KeptFile[];
  if (!files.length || files.some((f) => isFile(f.path))) return undefined;
  const kept = versionRows(ledger, ticket.id).flatMap((v) => v.files);
  const copies = files.flatMap((f) => kept.findLast((k) => k.rel === f.rel)?.path ?? []);
  return `「${ticket.title}」交过的文件都不在 ${dir} 里了，没法接着改：${files.map((f) => f.rel).join('、')}。${copies.length ? `留存的旧版：${copies.join('、')}` : '没有留存旧版'}`;
}
