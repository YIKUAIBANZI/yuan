import { execFile } from 'node:child_process';
import { closeSync, fsyncSync, openSync, renameSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { FilesPort } from '../types.ts';
import { systemExe } from './host.ts';

const TAR = systemExe('tar.exe'); // bsdtar，认 zip；PATH 上可能先碰到 Git 带的 GNU tar，它不认。

export const files: FilesPort = {
  mine: () => true,
  sealed: () => true,
  privateTo: () => true,
  noFollow: 0,
  sync(path) {
    if (statSync(path).isDirectory()) return;
    const fd = openSync(path, 'r+'); // 只读打开的句柄落不了盘。
    try { fsyncSync(fd); } finally { closeSync(fd); }
  },
  tmpRoot: tmpdir,
  rename(from, to) {
    for (const end = Date.now() + 3000;;) {
      try { renameSync(from, to); return; } catch (error) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '') || Date.now() > end) throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  },
  // TEMP 不能换：Git Bash 的 /tmp 是最先起来的那个 bash 的 TEMP，全机共用；指到一张票的目录，票一删，主人和元的 bash 都没有 /tmp 了。
  tmpEnv: (dir) => ({ TMPDIR: dir }),
  tmpDirs: () => [tmpdir()],
  tmpTooLong: () => false,
  devNull: 'nul', // os.devNull 的 \\.\nul 写法 git 打不开。
  privateDirs: (home) => {
    const roaming = join(home, 'AppData', 'Roaming', 'Microsoft'); const local = join(home, 'AppData', 'Local');
    return [join(roaming, 'Credentials'), join(roaming, 'Protect'), join(roaming, 'Vault'), join(local, 'Microsoft', 'Credentials'), join(local, 'Microsoft', 'Vault'), join(local, 'Yuan')];
  },
  packageDirs: (home) => ({ pnpm: join(home, 'AppData', 'Local', 'pnpm', 'store'), corepack: join(home, 'AppData', 'Local', 'node', 'corepack') }),
  async unpack(archive, into) { await promisify(execFile)(TAR, ['-xf', archive, '-C', into], { windowsHide: true }); },
  // 只列目录查不出内容坏没坏，所以真解一遍，解出来的丢掉。
  zipProblem: (path, signal) => new Promise((done, reject) => {
    execFile(TAR, ['-xOf', path], { signal, windowsHide: true, encoding: 'buffer', maxBuffer: 1024 ** 3 }, (error, _out, stderr) => {
      if (error && typeof error.code !== 'number') return reject(error);
      done(error ? `tar 退出码 ${error.code}：${stderr.toString('utf8').trim()}` : null);
    });
  }),
};
