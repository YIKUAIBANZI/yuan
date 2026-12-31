import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { OpenPort } from '../types.ts';

export const open = async (...args: string[]): Promise<void> => { await promisify(execFile)('/usr/bin/open', args); };

export const macOpen: OpenPort = {
  url: (url) => open(url),
  folder: (path) => open(path),
  reveal: (path) => open('-R', path),
  front: () => open('-b', 'cn.yikuaibanz.yuan'),
};
