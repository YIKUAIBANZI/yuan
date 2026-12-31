import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { platform } from '../platform/index.ts';
import { slashed, within } from '../platform/paths.ts';
import { BACKUP_FORMAT, git, sha256, tableCounts, walkFiles } from './backup.ts';
import type { BackupManifest } from './backup.ts';

export type RestoreResult = { ok: true; target: string; manifest: BackupManifest };
export class RestoreError extends Error { constructor(message: string, options?: { cause?: unknown }) { super(message, options); this.name = 'RestoreError'; } }

const isEmptyDir = (path: string) => statSync(path).isDirectory() && readdirSync(path).length === 0;
function readManifest(backup: string): BackupManifest {
  let manifest: BackupManifest;
  try { manifest = JSON.parse(readFileSync(join(backup, 'manifest.json'), 'utf8')) as BackupManifest; }
  catch (error) { throw new RestoreError('备份清单缺失或无法读取', { cause: error }); }
  if (manifest?.format !== BACKUP_FORMAT || !Array.isArray(manifest.files) || typeof manifest.tables !== 'object') throw new RestoreError('备份清单格式不认识');
  return manifest;
}
// 逐项核对：清单里的每个文件都要在、sha 对得上；清单外多出来的文件也算不对。
function verifyFiles(root: string, manifest: BackupManifest, only?: (path: string) => boolean): void {
  const listed = new Map(manifest.files.filter(f => !only || only(f.path)).map(f => [f.path, f]));
  for (const [path, file] of listed) {
    const full = join(root, path);
    if (!existsSync(full)) throw new RestoreError(`备份缺文件：${path}`);
    if (statSync(full).size !== file.bytes || sha256(full) !== file.sha256) throw new RestoreError(`备份文件校验不过：${path}`);
  }
  const actual = walkFiles(root).map(p => p.slice(root.length + 1).split('\\').join('/')).filter(p => p !== 'manifest.json' && (!only || only(p)));
  const extra = actual.filter(p => !listed.has(p));
  if (extra.length) throw new RestoreError(`备份里有清单外的文件：${extra.slice(0, 3).join('、')}`);
}

// 只恢复到不存在或为空的目录；先在旁边的暂存目录拼好、核对完，再一次 rename 过去，失败时目标保持原样。
export function restoreBackup(backupDir: string, targetDir: string): RestoreResult {
  const backup = resolve(backupDir); const target = resolve(targetDir);
  if (!existsSync(backup) || !statSync(backup).isDirectory()) throw new RestoreError(`找不到备份：${backup}`);
  if (existsSync(target) && !isEmptyDir(target)) throw new RestoreError(`目标目录不是空的，拒绝覆盖：${target}`);
  if (within(target, backup) || within(backup, target)) throw new RestoreError('目标目录不能和备份目录互相包含');
  const manifest = readManifest(backup);
  verifyFiles(backup, manifest);
  if (!manifest.files.some(f => f.path === 'ledger.db')) throw new RestoreError('备份里没有账本');
  if (manifest.memory && !manifest.files.some(f => f.path === 'memory.bundle')) throw new RestoreError('清单说有记忆，但备份里没有记忆包');
  mkdirSync(dirname(target), { recursive: true });
  const staging = join(dirname(target), `.${basename(target)}.restore-${randomBytes(4).toString('hex')}`);
  try {
    mkdirSync(staging, { mode: 0o700 });
    cpSync(join(backup, 'ledger.db'), join(staging, 'ledger.db'), { errorOnExist: true });
    for (const dir of ['archive', 'config', 'looks']) if (existsSync(join(backup, dir))) cpSync(join(backup, dir), join(staging, dir), { recursive: true, errorOnExist: true });
    if (manifest.memory) {
      // 不用 clone：clone 只带分支、丢掉其他引用，提交数会对不上。init 后把包里所有引用原样取回。
      const repo = join(staging, 'memory'); mkdirSync(repo);
      git(staging, repo, ['init', '--quiet']);
      git(staging, repo, ['config', '--local', 'user.name', 'yuan']); git(staging, repo, ['config', '--local', 'user.email', 'yuan@localhost']);
      git(staging, repo, ['fetch', '--quiet', '--update-head-ok', join(backup, 'memory.bundle'), '+refs/*:refs/*']);
      if (manifest.memory.branch) git(staging, repo, ['symbolic-ref', 'HEAD', manifest.memory.branch]);
      else git(staging, repo, ['update-ref', '--no-deref', 'HEAD', manifest.memory.head]);
      git(staging, repo, ['reset', '--quiet', '--hard', manifest.memory.head]);
    } else mkdirSync(join(staging, 'memory'));
    for (const dir of ['worktrees', 'backups', 'logs', 'run']) mkdirSync(join(staging, dir), { recursive: true });
    mkdirSync(join(staging, 'secrets'), { mode: 0o700 });
    // 落地后再核对一遍：复制过来的字节、账本行数、记忆提交数都要和清单一致。
    verifyFiles(staging, { ...manifest, files: manifest.files.filter(f => f.path !== 'memory.bundle') }, p => p === 'ledger.db' || p.startsWith('archive/') || p.startsWith('config/') || p.startsWith('looks/'));
    const db = new Database(join(staging, 'ledger.db'), { readonly: true, fileMustExist: true });
    try {
      if (JSON.stringify(tableCounts(db)) !== JSON.stringify(manifest.tables)) throw new RestoreError('恢复后的账本行数和清单不一致');
      if (Number(db.pragma('user_version', { simple: true })) !== manifest.migration_version) throw new RestoreError('恢复后的账本版本和清单不一致');
    } finally { db.close(); }
    if (manifest.memory) {
      const repo = join(staging, 'memory');
      if (Number(git(staging, repo, ['rev-list', '--all', '--count'])) !== manifest.memory.commits) throw new RestoreError('恢复后的记忆提交数和清单不一致');
      if (git(staging, repo, ['rev-parse', 'HEAD']) !== manifest.memory.head) throw new RestoreError('恢复后的记忆版本和清单不一致');
    }
    for (const path of walkFiles(staging)) if (!slashed(path).includes('/memory/.git/')) platform.files.sync(path);
    platform.files.sync(staging);
    // 目标在的话是空的，先拿掉：Windows 不让改名盖过已有的目录。
    if (existsSync(target)) rmdirSync(target);
    platform.files.rename(staging, target); platform.files.sync(dirname(target));
    return { ok: true, target, manifest };
  } catch (error) {
    try { rmSync(staging, { recursive: true, force: true }); } catch { /* 暂存目录是隐藏的，不影响目标 */ }
    if (error instanceof RestoreError) throw error;
    throw new RestoreError(`恢复没做成：${error instanceof Error ? error.message.split('\n')[0] : '未知错误'}`, { cause: error });
  }
}
