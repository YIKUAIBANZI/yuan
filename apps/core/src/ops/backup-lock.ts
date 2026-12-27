import { closeSync, constants, fsyncSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

// 这几个放单独文件：forget（Memory Writer）也要用，不能把收件箱、日志一串依赖带进去。
export class BackupError extends Error {
  readonly code: 'disk_full' | 'locked' | 'failed';
  constructor(code: BackupError['code'], message: string, options?: { cause?: unknown }) { super(message, options); this.name = 'BackupError'; this.code = code; }
}
const SNAPSHOT = /^\d{8}T\d{9}Z-[0-9a-f]{6}$/;
export const isSnapshotName = (name: string) => SNAPSHOT.test(name);

// 互斥锁：备份和 forget 不能同时动 backups/。锁里写 pid，进程已死的旧锁可接管。
export function takeBackupLock(dataDir: string): () => void {
  const dir = join(dataDir, 'backups'); mkdirSync(dir, { recursive: true });
  const file = join(dir, '.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      try { writeSync(fd, `${process.pid}\n`); fsyncSync(fd); } finally { closeSync(fd); }
      const ino = statSync(file).ino;
      return () => { try { if (statSync(file).ino === ino) unlinkSync(file); } catch { /* 已被接管或已删 */ } };
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw new BackupError('failed', '无法创建备份锁', { cause: error });
      const pid = Number(readFileSync(file, 'utf8').trim());
      let dead = !Number.isSafeInteger(pid) || pid <= 0;
      if (!dead) { try { process.kill(pid, 0); } catch (probe) { dead = probe instanceof Error && 'code' in probe && probe.code === 'ESRCH'; } }
      if (!dead) throw new BackupError('locked', '另一份备份或忘掉操作正在进行，稍后再试');
      unlinkSync(file);
    }
  }
  throw new BackupError('locked', '备份锁被反复占用，稍后再试');
}

