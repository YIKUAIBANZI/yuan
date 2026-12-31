import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { NetPort } from '../types.ts';

export const net: NetPort = {
  ssh: '/usr/bin/ssh',
  async systemProxy() {
    const { stdout } = await promisify(execFile)('/usr/sbin/scutil', ['--proxy']);
    const field = (name: string) => stdout.match(new RegExp(`^\\s*${name} : (\\S+)$`, 'm'))?.[1];
    return field('HTTPSEnable') === '1' ? `http://${field('HTTPSProxy')}:${field('HTTPSPort')}` : null;
  },
};
