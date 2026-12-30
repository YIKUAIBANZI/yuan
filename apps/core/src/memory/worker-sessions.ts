import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import { codexHome, codexInstall, ownCodexHome } from '../workers/codex.ts';
import { agentSessionFile } from '../workers/agent-sessions.ts';

// 用锁定版本的 codex 命令行删：会话文件和它状态库里那一行一起清；没有终端必须带 --force。
export function deleteCodexThread(home: string, threadId: string, codexDir: string): void {
  execFileSync(codexInstall().binary, ['delete', '--force', threadId], { env: { PATH: process.env.PATH ?? '', HOME: home, CODEX_HOME: codexDir }, stdio: 'ignore' });
}

export const syncDir = (path: string) => { const fd = openSync(path, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } };
const mentions = (path: string, terms: string[]) => (lstatSync(path).isDirectory()
  ? readdirSync(path, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => join(e.parentPath, e.name)) : [path])
  .some(file => { const bytes = readFileSync(file); return terms.some(t => bytes.includes(t)); });

type Held = { id: string; external_id: string; cwd: string | null; ticket_id: string | null; doomed: boolean; clear: string };

/**
 * 工人会话和直连对话的会话里提到要忘的话、或那单的任务 / 那条对话里有要忘的话：整份删掉，再清会话号。
 * 直连对话下次就从擦过的流水新开会话。Codex 和 Claude 的会话在 home 下，没给 home 就不找。
 */
export function forgetWorkerSessions(db: Database.Database, dataDir: string, terms: string[], doomedTickets: Set<string>, doomedConvs: Set<string>, home: string | undefined, deleteCodex: (home: string, threadId: string, codexDir: string) => void): void {
  const workers = (db.prepare('SELECT s.id, s.external_id, s.cwd, (SELECT ticket_id FROM assignments WHERE session_id=s.id LIMIT 1) AS ticket_id FROM sessions s WHERE s.external_id IS NOT NULL')
    .all() as Omit<Held, 'doomed' | 'clear'>[]).map(r => ({ ...r, doomed: r.ticket_id !== null && doomedTickets.has(r.ticket_id), clear: 'UPDATE sessions SET external_id=NULL WHERE id=?' }));
  // 旁聊没有自己的文件夹，用它挂着的那条直连对话的。
  const direct = (db.prepare('SELECT c.id, c.session_id AS external_id, COALESCE(c.cwd, p.cwd) AS cwd, NULL AS ticket_id FROM conversations c LEFT JOIN conversations p ON p.id=c.parent_id WHERE c.session_id IS NOT NULL')
    .all() as Omit<Held, 'doomed' | 'clear'>[]).map(r => ({ ...r, doomed: doomedConvs.has(r.id), clear: 'UPDATE conversations SET session_id=NULL WHERE id=?' }));
  const rows: Held[] = [...workers, ...direct];
  // 工人的在元的 Codex 目录，直连对话的在主人自己的 ~/.codex：那里只删账本里有号的这几条，别的一概不碰。
  const rollouts = (home ? [codexHome(home), ownCodexHome(home)] : []).flatMap(dir => {
    const root = join(dir, 'sessions');
    return existsSync(root) ? readdirSync(root, { recursive: true, encoding: 'utf8' }).map(f => ({ dir, path: join(root, f) })) : [];
  });
  for (const row of rows) {
    const rollout = rollouts.find(f => f.path.endsWith(`-${row.external_id}.jsonl`));
    // Claude 按工作目录的真实路径起项目目录名；工作目录可能已经删了，库里存的本来就是真实路径，直接用。
    const project = home && row.cwd && join(home, '.claude', 'projects', (existsSync(row.cwd) ? realpathSync(row.cwd) : row.cwd).replace(/[^a-zA-Z0-9]/g, '-'));
    // 同名目录里是 Claude 的子 agent 记录和大块工具结果，和 .jsonl 是同一份会话。
    const files = [...project ? [join(project, `${row.external_id}.jsonl`), join(project, row.external_id)] : [],
      agentSessionFile(dataDir, row.external_id), `${agentSessionFile(dataDir, row.external_id)}.tmp`].filter(p => existsSync(p));
    const found = rollout ? [rollout.path, ...files] : files;
    if (!found.length || (!row.doomed && !found.some(p => mentions(p, terms)))) continue;
    // 先删文件再清会话号：中途崩了，重跑还能按会话号找到文件。
    if (rollout && home) { deleteCodex(home, row.external_id, rollout.dir); syncDir(dirname(rollout.path)); }
    for (const path of files) { rmSync(path, { recursive: true, force: true }); syncDir(dirname(path)); }
    db.prepare(row.clear).run(row.id);
  }
}
