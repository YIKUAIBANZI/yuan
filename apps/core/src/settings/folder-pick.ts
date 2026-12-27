// 真机的选文件夹面板和按名字找文件夹。只经 execFile 传参，不拼 shell。
import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { promisify } from 'node:util';
import type { FolderPort } from './mac-port.ts';

const run = promisify(execFile);

/** osascript 回的是 "/Users/x/foo/\n"：去掉换行和末尾斜杠。 */
export function pickedPath(stdout: string): string {
  const line = stdout.trim();
  return line.length > 1 ? line.replace(/\/+$/, '') : line;
}
/** 主人在面板上点了取消：osascript 报 -128。 */
export function cancelled(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'stderr' in error && String(error.stderr).includes('(-128)');
}
/** Spotlight 按文件名精确找文件夹。值里的反斜杠、引号要转义，星号在 Spotlight 里是通配也要转义。 */
export function spotlightQuery(name: string): string {
  return `kMDItemFSName == "${name.replace(/[\\"*]/g, (ch) => `\\${ch}`)}" && kMDItemContentType == "public.folder"`;
}
export const lines = (stdout: string) => stdout.split('\n').filter((l) => l.length > 0);

export function realFolders(env: NodeJS.ProcessEnv): FolderPort {
  const childEnv = { HOME: env.HOME, PATH: '/usr/bin:/bin' };
  return {
    async pick() {
      try {
        return pickedPath((await run('/usr/bin/osascript', ['-e', 'POSIX path of (choose folder)'], { env: childEnv })).stdout);
      } catch (error) {
        if (cancelled(error)) return null;
        throw error;
      }
    },
    async find(name) {
      // 5 秒还没找完就用已经找到的那些。
      const stdout = await run('/usr/bin/mdfind', [spotlightQuery(name)], { env: childEnv, timeout: 5000 })
        .then((r) => r.stdout, (error: { killed?: boolean; stdout?: string }) => { if (error.killed) return error.stdout ?? ''; throw error; });
      return lines(stdout).filter((p) => statSync(p, { throwIfNoEntry: false })?.isDirectory());
    },
  };
}
