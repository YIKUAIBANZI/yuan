import { execFileSync } from 'node:child_process';
import { createHash, randomInt } from 'node:crypto';
import { closeSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, rmSync, statSync, writeSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import Database from 'better-sqlite3';
import type { CoreEvent } from '@yuan/shared';
import type { Ledger } from '../ledger/db.ts';
import { emitInbox } from '../ledger/inbox.ts';
import { logMemory } from '../log.ts';
import { zonedTimestamp } from '../memory/archive.ts';
import { isPartialSnapshot } from '../memory/forget.ts';
import { platform } from '../platform/index.ts';
import { BackupError, isSnapshotName, takeBackupLock } from './backup-lock.ts';

export { BackupError, isSnapshotName, takeBackupLock };

// SPEC §5.8：备份放 backups/<时间戳>/，保留 7 份；先写临时目录、fsync，再 rename，不留半份。
export const BACKUP_KEEP = 7;
export const BACKUP_FORMAT = 1;
export type BackupReason = 'manual' | 'daily' | 'pre_migration' | 'after_forget';
export type BackupManifest = {
  format: number; created_at: string; reason: BackupReason; migration_version: number;
  tables: Record<string, number>; files: { path: string; sha256: string; bytes: number }[];
  memory: { commits: number; head: string; branch: string | null } | null;
};
export type BackupResult = { ok: true; name: string; dir: string; manifest: BackupManifest; pruned: string[] };

// 只认带 manifest 的完整快照；.tmp-* 和 .lock 都不算一份备份。
export function listSnapshots(dataDir: string): string[] {
  const dir = join(dataDir, 'backups'); if (!existsSync(dir)) return [];
  return readdirSync(dir).filter(name => isSnapshotName(name) && existsSync(join(dir, name, 'manifest.json'))).sort();
}
export function snapshotTime(name: string): Date {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z/.exec(name);
  if (!m) return new Date(Number.NaN);
  const [y = 0, mo = 1, d = 0, h = 0, mi = 0, s = 0, ms = 0] = m.slice(1).map(Number);
  return new Date(Date.UTC(y, mo - 1, d, h, mi, s, ms));
}
// 后缀只用数字：带小写字母时，`backups/<名字>` 约 2% 会被脱敏当成密钥打码。
const stampName = (now: Date) => `${now.toISOString().replace(/[-:.]/g, '')}-${String(randomInt(1e6)).padStart(6, '0')}`;

export const gitEnv = (dataDir: string): NodeJS.ProcessEnv => ({ PATH: process.env.PATH, HOME: dataDir, LANG: 'C.UTF-8', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' });
export const git = (dataDir: string, cwd: string, args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: gitEnv(dataDir), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 }).trim();
// 分块读：账本几百 MB，整份读进来 core 的内存会瞬时多出这么多。
export function sha256(path: string): string {
  const hash = createHash('sha256'); const chunk = Buffer.allocUnsafe(1024 * 1024);
  const fd = openSync(path, 'r');
  try { for (let n; (n = readSync(fd, chunk)) > 0;) hash.update(chunk.subarray(0, n)); } finally { closeSync(fd); }
  return hash.digest('hex');
}
export function walkFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (path: string) => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new BackupError('failed', `备份范围里有软链，拒绝跟随：${path}`);
    if (stat.isFile()) { out.push(path); return; }
    if (stat.isDirectory()) for (const name of readdirSync(path).sort()) walk(join(path, name));
  };
  if (existsSync(root)) walk(root);
  return out;
}
export function tableCounts(db: Database.Database): Record<string, number> {
  const names = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map(r => r.name);
  return Object.fromEntries(names.map(name => [name, (db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n]));
}

type BackupOptions = {
  dataDir: string; timezone: string; reason: BackupReason; now?: Date;
  /** core 自己的连接（迁移前备份时账本已打开）；不给就只读打开，不跑迁移、不拿 core 锁。 */
  db?: Database.Database;
  /** 测试用：在某一步注入故障（例如 ENOSPC）。 */
  fault?: (step: string) => void;
  keep?: number;
};
export function createBackup(options: BackupOptions): BackupResult {
  const { dataDir, timezone, reason, fault } = options; const now = options.now ?? new Date();
  const root = join(dataDir, 'backups');
  const release = takeBackupLock(dataDir);
  const name = stampName(now); const tmp = join(root, `.tmp-${name}`); const dir = join(root, name);
  let step = 'prepare';
  try {
    // 上次崩溃留下的半份目录先清掉；持锁时不会有别人在写。
    for (const stale of readdirSync(root).filter(isPartialSnapshot)) rmSync(join(root, stale), { recursive: true, force: true, maxRetries: 10 });
    mkdirSync(tmp, { mode: 0o700 });
    step = 'ledger'; fault?.(step);
    const source = options.db ?? new Database(join(dataDir, 'ledger.db'), { readonly: true, fileMustExist: true });
    try {
      // VACUUM INTO 是一致快照，只读连接也能做，不打断 core 的写入。
      source.prepare('VACUUM INTO ?').run(join(tmp, 'ledger.db'));
    } finally { if (!options.db) source.close(); }
    const copy = new Database(join(tmp, 'ledger.db'), { readonly: true, fileMustExist: true });
    let tables: Record<string, number>; let migrationVersion: number;
    try { tables = tableCounts(copy); migrationVersion = Number(copy.pragma('user_version', { simple: true })); } finally { copy.close(); }
    step = 'memory'; fault?.(step);
    let memory: BackupManifest['memory'] = null;
    const repo = join(dataDir, 'memory');
    if (existsSync(join(repo, '.git'))) {
      let head = '';
      try { head = git(dataDir, repo, ['rev-parse', '--verify', '-q', 'HEAD']); } catch { head = ''; }
      if (head) {
        git(dataDir, repo, ['bundle', 'create', join(tmp, 'memory.bundle'), '--all']);
        git(dataDir, repo, ['bundle', 'verify', join(tmp, 'memory.bundle')]);
        let branch: string | null = null;
        try { branch = git(dataDir, repo, ['symbolic-ref', '-q', 'HEAD']) || null; } catch { branch = null; }
        memory = { commits: Number(git(dataDir, repo, ['rev-list', '--all', '--count'])), head, branch };
      }
    }
    step = 'archive'; fault?.(step);
    // [假设] archive 由 Writer 追加写；复制时正好在写的那一行可能是半行，读档本来就容忍半行。
    if (existsSync(join(dataDir, 'archive'))) cpSync(join(dataDir, 'archive'), join(tmp, 'archive'), { recursive: true, verbatimSymlinks: true, errorOnExist: true });
    step = 'config'; fault?.(step);
    if (existsSync(join(dataDir, 'config'))) cpSync(join(dataDir, 'config'), join(tmp, 'config'), { recursive: true, verbatimSymlinks: true, errorOnExist: true });
    step = 'looks'; fault?.(step);
    if (existsSync(join(dataDir, 'looks'))) cpSync(join(dataDir, 'looks'), join(tmp, 'looks'), { recursive: true, verbatimSymlinks: true, errorOnExist: true });
    step = 'manifest'; fault?.(step);
    const files = walkFiles(tmp).map(path => ({ path: relative(tmp, path).split('\\').join('/'), sha256: sha256(path), bytes: statSync(path).size }));
    const manifest: BackupManifest = { format: BACKUP_FORMAT, created_at: zonedTimestamp(now, timezone), reason, migration_version: migrationVersion, tables, files, memory };
    const manifestPath = join(tmp, 'manifest.json'); const fd = openSync(manifestPath, 'wx', 0o600);
    try { const bytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`); let offset = 0; while (offset < bytes.length) offset += writeSync(fd, bytes, offset); } finally { closeSync(fd); }
    step = 'fsync'; fault?.(step);
    for (const path of walkFiles(tmp)) platform.files.sync(path);
    const dirs = new Set<string>(); for (const path of walkFiles(tmp)) for (let d = dirname(path); d.startsWith(tmp); d = dirname(d)) dirs.add(d);
    for (const d of dirs) platform.files.sync(d);
    step = 'rename'; fault?.(step);
    platform.files.rename(tmp, dir); platform.files.sync(root);
    // 新的一份落稳之后才删最早的，失败时旧的 7 份一个不少。
    step = 'prune';
    const pruned: string[] = [];
    const all = listSnapshots(dataDir);
    for (const old of all.slice(0, Math.max(0, all.length - (options.keep ?? BACKUP_KEEP)))) { rmSync(join(root, old), { recursive: true, force: true, maxRetries: 10 }); pruned.push(old); }
    if (pruned.length) platform.files.sync(root);
    return { ok: true, name, dir, manifest, pruned };
  } catch (error) {
    try { rmSync(tmp, { recursive: true, force: true, maxRetries: 10 }); } catch { /* 下次备份开头再清 */ }
    if (error instanceof BackupError) throw error;
    const code = error instanceof Error && 'code' in error ? (error as { code?: unknown }).code : undefined;
    if (code === 'ENOSPC' || (error instanceof Error && /SQLITE_FULL|database or disk is full|No space left/i.test(error.message))) throw new BackupError('disk_full', '磁盘空间不足，备份没做成', { cause: error });
    throw new BackupError('failed', `备份没做成（卡在 ${stepLabel(step)}）`, { cause: error });
  } finally { release(); }
}
const stepLabel = (step: string) => ({ prepare: '准备目录', ledger: '复制账本', memory: '打包记忆', archive: '复制原话', config: '复制配置', looks: '复制头像', manifest: '写清单', fsync: '落盘', rename: '收尾改名', prune: '清理旧备份' } as Record<string, string>)[step] ?? step;

// core 内触发的备份：失败要大声（F13）——写日志、出告警卡、推到看板；不静默跳过。
export function backupInCore(options: BackupOptions & { ledger: Ledger; emit: (event: CoreEvent) => void }): BackupResult | null {
  const { dataDir, timezone, ledger, emit } = options;
  try {
    const result = createBackup(options);
    logMemory(dataDir, timezone, { type: 'backup', reason: options.reason, name: result.name, pruned: result.pruned });
    return result;
  } catch (error) {
    const text = error instanceof Error ? error.message : '备份没做成';
    const code = error instanceof BackupError ? error.code : 'failed';
    logMemory(dataDir, timezone, { type: 'backup_failed', reason: options.reason, code, text });
    // 同一天同类失败只出一张卡，不刷屏；卡上写明旧备份没动。
    const day = zonedTimestamp(options.now ?? new Date(), timezone).slice(0, 10);
    ledger.db.prepare("INSERT OR IGNORE INTO inbox_items(id,kind,ref_id,body,status,created_at) VALUES(?,'alert',NULL,?,'open',?)")
      .run(`backup-failed:${day}:${code}`, JSON.stringify({ type: 'backup_failed', reason: options.reason, title: '备份没做成', text: `${text}。已有的备份没有动。` }), new Date().toISOString());
    emitInbox(ledger, emit);
    return null;
  }
}

// 每天第一次闲置时备份一次（D42/D64 事件触发，不用固定钟点）。
export function backedUpToday(dataDir: string, timezone: string, now: Date): boolean {
  const today = zonedTimestamp(now, timezone).slice(0, 10);
  return listSnapshots(dataDir).some(name => { const t = snapshotTime(name); return Number.isFinite(t.getTime()) && zonedTimestamp(t, timezone).slice(0, 10) === today; });
}
export function lastBackupAt(dataDir: string): Date | null {
  const last = listSnapshots(dataDir).at(-1); return last ? snapshotTime(last) : null;
}
