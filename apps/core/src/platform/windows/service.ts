import { connect, createServer } from 'node:net';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import type { ServicePort } from '../types.ts';
import { GONE, logFile, RUN_KEY, runName, startHidden, writeScript } from './autostart.ts';
import { systemExe } from './host.ts';
import { ipc } from './ipc.ts';

export const autostartOn = (dataDir: string): boolean => spawnSync(systemExe('reg.exe'), ['query', RUN_KEY, '/v', runName(dataDir)], { windowsHide: true, stdio: 'ignore' }).status === 0;

const PLAIN = /^[A-Za-z0-9_+=:./\\-]+$/;
// PowerShell 把弯引号也当引号，一起双写。
const quote = (text: string) => (PLAIN.test(text) ? text : `'${text.replace(/['‘’‚‛]/g, '$&$&')}'`);

export const service: ServicePort = {
  // Windows 上给别的进程发 SIGTERM 等于强杀，所以开一条管道听「停」。管道默认只有这个账号写得进来。
  onStopRequest(dataDir, onStop) {
    const server = createServer((socket) => {
      socket.on('error', (error) => { console.error('[stop]', error.message); });
      socket.once('data', () => { socket.end('ok'); onStop(); });
    });
    server.on('error', (error) => { console.error('[stop] 听不了停止请求：', error.message); });
    server.listen(ipc.path(dataDir, 'stop')).unref();
    // 关掉终端窗口、注销时系统给的是它，几秒后强杀。
    process.on('SIGHUP', onStop);
    return () => { server.close(); process.off('SIGHUP', onStop); };
  },
  requestStop: (dataDir) => new Promise((resolve, reject) => {
    const socket = connect(ipc.path(dataDir, 'stop'));
    socket.setTimeout(5000, () => { socket.destroy(new Error('5 秒没有回应')); });
    socket.once('connect', () => { socket.write('stop'); });
    socket.once('data', () => { socket.destroy(); resolve(); });
    socket.once('error', reject);
    socket.once('end', () => { reject(new Error('没有回应就断了')); });
  }),
  relaunch({ dataDir, env }) {
    if (!autostartOn(dataDir)) return { kind: 'foreground', text: '没开开机自启，在这个终端里前台启动' };
    try { writeScript(dataDir, env); startHidden(dataDir); } catch (error) { return { kind: 'failed', text: (error as Error).message }; }
    return { kind: 'started', text: '在后台跑着', waiting: '后台在起元', log: logFile(dataDir) };
  },
  startHidden({ dataDir, env }) {
    writeScript(dataDir, env);
    const log = logFile(dataDir);
    const text = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');
    const before = text().length;
    startHidden(dataDir, 'once');
    return { log, failed: () => {
      const said = text().slice(before);
      return said.includes(GONE) ? said.replace(GONE, '').trim().split(/\r?\n/).slice(-8).join('\n') : null;
    } };
  },
  typed(words) {
    const line = words.map(quote).join(' ');
    return line.startsWith("'") ? `& ${line}` : line;
  },
};
