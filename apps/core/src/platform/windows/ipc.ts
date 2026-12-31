import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { IpcPort } from '../types.ts';

export const ipc: IpcPort = {
  path: (dir, name) => `\\\\.\\pipe\\yuan-${createHash('sha256').update(resolve(dir).toLowerCase()).digest('hex').slice(0, 12)}-${name}`,
  clear() {},
};
