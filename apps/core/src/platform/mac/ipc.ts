import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { IpcPort } from '../types.ts';

export const ipc: IpcPort = {
  path: (dir, name) => join(dir, `${name}.sock`),
  // 上一轮崩掉留下的 socket 文件会让 listen 报 EADDRINUSE。
  clear: (path) => rmSync(path, { force: true }),
};
