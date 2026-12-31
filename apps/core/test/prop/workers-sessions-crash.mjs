// 子 agent 进程的预载：写会话历史写到第 CRASH_AT 次时只写一半就被杀。
/* global process */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const at = Number(process.env.CRASH_AT ?? 0); const real = fs.writeFileSync; let seen = 0;
fs.writeFileSync = (file, data, options) => {
  if (/[\\/](worker-sessions|yuan-agent)[\\/][^\\/]+$/.test(String(file)) && ++seen === at) {
    real(file, String(data).slice(0, Math.max(1, String(data).length >> 1)), options);
    process.kill(process.pid, 'SIGKILL');
  }
  return real(file, data, options);
};
syncBuiltinESMExports();
