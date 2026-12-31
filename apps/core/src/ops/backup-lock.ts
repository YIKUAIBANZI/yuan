import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// 这几个放单独文件：forget（Memory Writer）也要用，不能把收件箱、日志一串依赖带进去。
export class BackupError extends Error {
  readonly code: 'disk_full' | 'locked' | 'failed';
  constructor(code: BackupError['code'], message: string, options?: { cause?: unknown }) { super(message, options); this.name = 'BackupError'; this.code = code; }
}
const SNAPSHOT = /^\d{8}T\d{9}Z-[0-9a-f]{6}$/;
export const isSnapshotName = (name: string) => SNAPSHOT.test(name);

const codeOf = (error: unknown) => error instanceof Error && 'code' in error ? error.code : undefined;

/** 进程号会被系统发给别的程序，带上开始时间才认得准是谁。没有这个进程就是空的。 */
function processMark(pid: string): string {
  const ps = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', pid], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });
  if (ps.error) throw new BackupError('failed', '查不了谁拿着备份锁', { cause: ps.error });
  return ps.stdout.trim() && `${pid} ${ps.stdout.trim()}`;
}

/** 写好内容再一步挂上去：别人看得见锁的时候，里面一定有主。已经有锁就回 false。 */
function hang(file: string): boolean {
  const temporary = `${file}-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(temporary, processMark(String(process.pid)), { mode: 0o600 });
    linkSync(temporary, file);
    return true;
  } catch (error) {
    if (codeOf(error) === 'EEXIST') return false;
    throw error instanceof BackupError ? error : new BackupError('failed', '无法创建备份锁', { cause: error });
  } finally { rmSync(temporary, { force: true }); }
}

function abandoned(file: string): boolean {
  let content: string;
  try { content = readFileSync(file, 'utf8').trim(); } catch (error) { if (codeOf(error) === 'ENOENT') return true; throw error; }
  const pid = /^[1-9]\d*(?= )/.exec(content)?.[0];
  return pid === undefined || processMark(pid) !== content;
}

function acquire(file: string): void {
  if (hang(file)) return;
  const busy = () => new BackupError('locked', '另一份备份或忘掉操作正在进行，稍后再试');
  if (!abandoned(file)) throw busy();
  // 清旧锁也要排队，排到了再看一眼：不然会把别人刚接管的新锁当旧锁删掉。
  acquire(`${file}.stale`);
  try { if (abandoned(file)) rmSync(file, { force: true }); } finally { rmSync(`${file}.stale`, { force: true }); }
  if (!hang(file)) throw busy();
}

// 互斥锁：备份和 forget 不能同时动 backups/。拿着锁的进程死了，锁就能接管。
export function takeBackupLock(dataDir: string): () => void {
  const dir = join(dataDir, 'backups'); mkdirSync(dir, { recursive: true });
  const file = join(dir, '.lock');
  acquire(file);
  let held = true;
  return () => { if (held) rmSync(file, { force: true }); held = false; };
}
