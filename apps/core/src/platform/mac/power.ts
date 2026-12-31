import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { CORE_ENTRY } from '../entry.ts';
import type { AwakeKind, PowerPort } from '../types.ts';
import { LAUNCHD_LABEL, plistEnv, plistFile, renderPlist, stableNode } from './launchd.ts';

// -i 挡空闲睡眠，电池上也算；-s 挡系统睡眠，只在接电源时生效。
const FLAG: Record<AwakeKind, string> = { busy: '-i', plugged: '-s' };

export function macPower({ dataDir, env }: { dataDir: string; env: NodeJS.ProcessEnv }): PowerPort {
  const home = env.HOME ?? '';
  const file = plistFile(home);
  const child: Record<AwakeKind, ChildProcess | undefined> = { busy: undefined, plugged: undefined };
  return {
    autostart: () => existsSync(file),
    // 只写文件不碰 launchctl：本进程可能就是 launchd 起的，bootout 会把自己杀了；下次登录自然生效。
    setAutostart(on) {
      if (!on) { rmSync(file, { force: true }); return; }
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, renderPlist({ label: LAUNCHD_LABEL, node: stableNode(process.execPath, env.PATH ?? ''), entry: CORE_ENTRY, dataDir, env: plistEnv(env, home).env }));
    },
    hold(kind) { child[kind] = spawn('caffeinate', [FLAG[kind], '-w', String(process.pid)], { stdio: 'ignore' }); },
    release(kind) { child[kind]?.kill(); child[kind] = undefined; },
    held(kind) { const c = child[kind]; return c !== undefined && c.exitCode === null && c.signalCode === null; },
  };
}
