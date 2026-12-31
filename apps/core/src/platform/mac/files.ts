import { execFile } from 'node:child_process';
import { closeSync, constants, fsyncSync, openSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { FilesPort } from '../types.ts';

const mine: FilesPort['mine'] = (stat) => stat.uid === process.getuid?.();

export const files: FilesPort = {
  mine,
  sealed: (stat, mode) => mine(stat) && (stat.mode & 0o7777) === mode,
  privateTo: (stat) => mine(stat) && (stat.mode & 0o077) === 0,
  noFollow: constants.O_NOFOLLOW,
  sync(path) { const fd = openSync(path, 'r'); try { fsyncSync(fd); } finally { closeSync(fd); } },
  tmpRoot: () => '/tmp',
  rename: (from, to) => { renameSync(from, to); },
  tmpEnv: (dir) => ({ TMPDIR: dir }),
  tmpDirs: () => ['/tmp', '/private/tmp'],
  // CC 的目录 <TMPDIR>/claude-<uid> 超过 44 字节就静默回退到 /tmp/claude-<uid>。
  tmpTooLong: (dir) => Buffer.byteLength(join(dir, `claude-${process.getuid?.()}`)) > 44,
  devNull: '/dev/null',
  privateDirs: (home) => ['/Volumes', '/Library/Keychains', join(home, 'Library/Keychains')],
  packageDirs: (home) => ({ pnpm: join(home, 'Library/pnpm/store'), corepack: join(home, '.cache/node/corepack') }),
  // macOS 的 bsdtar 认 gzip、bzip2、xz、zip、zstd。
  async unpack(archive, into) { await promisify(execFile)('/usr/bin/tar', ['-xf', archive, '-C', into]); },
  zipProblem: (path, signal) => new Promise((done, reject) => {
    execFile('/usr/bin/unzip', ['-tqq', path], { signal }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') return reject(error);
      // 退出码 1 是有提醒但解得开。
      done(!error || error.code === 1 ? null : `unzip 退出码 ${error.code}：${(stderr || stdout).trim()}`);
    });
  }),
};
