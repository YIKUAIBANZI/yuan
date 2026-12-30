// 新票只借旧票的一点内容：取用那一刻复制固定副本，旧票的原件、验收和目录都不受影响。
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import type { Ticket } from '@yuan/shared';
import { SYSTEM_TIMEZONE } from '../config.ts';
import { logFailure } from '../log.ts';
import { listArtifacts } from '../workers/task-dir.ts';
import { unfinished } from '../workers/takeover.ts';
import { branchTip } from '../workers/worktree.ts';
import { ticketBranch } from './assignments.ts';
import type { Ledger } from './db.ts';
import { isFile, keepRef } from './kept.ts';
import { botFiles, FORGOTTEN } from './related.ts';
import { Tickets, type RefProduct } from './tickets.ts';

/** take 只借什么；excerpt 摘出来的原文；files 那张票交过的文件名。 */
export type RefArg = { ticket_id: string; take: string; files?: string[] | undefined; excerpt?: string | undefined };
type Checked = Omit<RefProduct, 'at' | 'files'> & { from: { name: string; path: string }[] };
type Handed = { name: string; rel: string; path: string };

/** 一张不带仓库的票或专岗的票交过的文件。没做完、没做成的没登记，从它目录里现找，别的票登记过的除外。 */
function handedBy(ledger: Ledger, from: Ticket): Handed[] {
  const m = JSON.parse(from.mandate) as { task_dir?: string; hand?: { outputs: { path: string }[] } };
  if (from.bot_id) return (m.hand?.outputs.map((o) => o.path) ?? botFiles(ledger, from.id).get(from.id) ?? []).map((path) => ({ name: basename(path), rel: basename(path), path }));
  const listed = ledger.db.prepare('SELECT name,COALESCE(rel_path,name) AS rel,path FROM agent_files WHERE ticket_id=? ORDER BY path').all(from.id) as Handed[];
  if (m.task_dir === undefined || (from.status === 'ended' && !unfinished(from))) return listed;
  const known = new Set(ledger.db.prepare('SELECT path FROM agent_files WHERE ticket_id IS NOT NULL').pluck().all() as string[]);
  return [...listed, ...listArtifacts(m.task_dir, { unreadable: (path, error) => logFailure(ledger.dataDir, SYSTEM_TIMEZONE, 'artifact_dir_unreadable', error, { ticket_id: from.id, path }) }).filter((f) => !known.has(f.path))];
}

/** 当场校验，不复制。dryRun 不碰 git。 */
export function checkRefs(ledger: Ledger, refs: readonly RefArg[], dryRun: boolean): { ok: true; refs: Checked[] } | { ok: false; code: string; text: string } {
  const no = (code: string, text: string) => ({ ok: false as const, code, text });
  const tickets = new Tickets(ledger); const out: Checked[] = [];
  for (const r of refs) {
    const from = tickets.get(r.ticket_id);
    if (!from || from.title === FORGOTTEN) return no('ref_unknown', `没有这张票，或者已经忘掉了：${r.ticket_id}`);
    const base = { ticket_id: from.id, title: from.title, take: r.take, accepted: from.accepted_at !== null, ...(r.excerpt && { excerpt: r.excerpt }) };
    const { repo } = JSON.parse(from.mandate) as { repo?: string | null };
    if (repo) {
      if (r.files?.length) return no('ref_file_unknown', `「${from.title}」带仓库，没有单独交的文件：去掉 files，要看哪个文件写进 take`);
      const branch = ticketBranch(ledger, from.id);
      const commit = branch === undefined || dryRun ? null : branchTip(repo, branch);
      if (commit === null && !r.excerpt && (branch === undefined || !dryRun)) return no('ref_branch_gone', `「${from.title}」没有还在的任务分支，要借什么摘进 excerpt`);
      out.push({ ...base, repo, ...(commit !== null && { commit }), from: [] });
      continue;
    }
    if (!r.excerpt && !r.files?.length) return no('ref_empty', `借「${from.title}」的内容，excerpt（摘出来的原文）和 files（它交过的文件名）至少给一样`);
    const handed = r.files?.length ? handedBy(ledger, from) : [];
    const picked: Checked['from'] = [];
    for (const name of new Set(r.files)) {
      const exact = handed.filter((f) => f.rel === name || f.path === name); const hit = exact.length ? exact : handed.filter((f) => f.name === name);
      if (hit.length !== 1) return no('ref_file_unknown', `「${from.title}」${hit.length ? `有几个「${name}」，写全相对路径` : `没交过「${name}」`}。它交过：${(hit.length ? hit : handed).map((f) => f.rel).join('、') || '没有文件'}`);
      const file = hit[0] as Handed;
      if (!isFile(file.path)) return no('ref_file_gone', `「${from.title}」交的「${name}」已经不在磁盘上了：${file.path}`);
      picked.push({ name: file.name, path: file.path });
    }
    out.push({ ...base, from: picked });
  }
  return { ok: true, refs: out };
}

export const takeRefs = (ledger: Ledger, refs: readonly Checked[]): RefProduct[] => refs.map(({ from, ...r }) => ({ ...r, at: new Date().toISOString(),
  ...(from.length && { files: from.map((f) => ({ name: f.name, from: f.path, ...keepRef(ledger.dataDir, r.ticket_id, f.path) })) }) }));

export const refsOf = (mandate: string): RefProduct[] => (JSON.parse(mandate) as { refs?: RefProduct[] }).refs ?? [];

/** 来源票忘掉了：别的票和清单步骤里借它的那条一起去掉，摘录里不一定带着关键词。副本已经删了的文件也去掉。 */
export function dropRefs(db: Ledger['db'], forgotten: ReadonlySet<string>): void {
  for (const [table, column] of [['tickets', 'mandate'], ['plan_steps', 'spec']] as const) {
    const save = db.prepare(`UPDATE ${table} SET ${column}=? WHERE rowid=?`);
    for (const row of db.prepare(`SELECT rowid AS n,${column} AS body FROM ${table} WHERE instr(${column},'"refs":')>0`).all() as { n: number; body: string }[]) {
      const body = JSON.parse(row.body) as { refs?: Pick<RefProduct, 'ticket_id' | 'files'>[] };
      if (!Array.isArray(body.refs)) continue;
      const refs = body.refs.filter((r) => !forgotten.has(r.ticket_id)).map((r) => table === 'tickets' && r.files ? { ...r, files: r.files.filter((f) => existsSync(f.path)) } : r);
      const next = JSON.stringify({ ...body, refs: refs.length ? refs : undefined });
      if (next !== row.body) save.run(next, row.n);
    }
  }
}
