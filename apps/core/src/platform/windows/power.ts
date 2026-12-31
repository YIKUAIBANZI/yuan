import { spawnSync } from 'node:child_process';
import type { AwakeKind, PowerPort } from '../types.ts';
import { RUN_KEY, runName, runValue, writeScript } from './autostart.ts';
import { host, systemExe } from './host.ts';
import { autostartOn } from './service.ts';

function reg(args: string[]): void {
  const r = spawnSync(systemExe('reg.exe'), args, { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`改不了启动项：${r.stderr.trim() || r.error?.message || `退出码 ${String(r.status)}`}`);
}

export function windowsPower({ dataDir, env }: { dataDir: string; env: NodeJS.ProcessEnv }): PowerPort {
  const on: Record<AwakeKind, boolean> = { busy: false, plugged: false };
  const set = (kind: AwakeKind, want: boolean) => {
    if (on[kind] === want) return;
    on[kind] = want;
    host.call('awake', { kind, on: want }).catch((error: unknown) => { on[kind] = false; console.error(error); });
  };
  return {
    autostart: () => autostartOn(dataDir),
    // 只写启动项，下次登录生效；正在跑的不动。
    setAutostart(want) {
      if (!want) { if (autostartOn(dataDir)) reg(['delete', RUN_KEY, '/v', runName(dataDir), '/f']); return; }
      writeScript(dataDir, env);
      reg(['add', RUN_KEY, '/v', runName(dataDir), '/t', 'REG_SZ', '/d', runValue(dataDir), '/f']);
    },
    hold: (kind) => { set(kind, true); },
    release: (kind) => { set(kind, false); },
    held: (kind) => on[kind],
  };
}
