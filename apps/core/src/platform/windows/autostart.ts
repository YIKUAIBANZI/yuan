import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { BUNDLED_CLI, CORE_ENTRY } from '../entry.ts';
import { PROXY_KEYS } from '../proxy.ts';
import { powershellSync, systemExe } from './host.ts';

export const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
/** 注册表里这一项叫什么：默认数据目录就叫 Yuan，别的带上目录的指纹，互不覆盖。 */
export function runName(dataDir: string): string {
  if (relative(join(homedir(), 'yuan-data'), dataDir) === '') return 'Yuan';
  return `Yuan-${createHash('sha256').update(resolve(dataDir).toLowerCase()).digest('hex').slice(0, 12)}`;
}

/** 只跑一次的那种退了，在日志里留这一行。 */
export const GONE = '[core 退出了]';
export const scriptFile = (dataDir: string) => join(dataDir, 'run', 'autostart.cmd');
export const logFile = (dataDir: string) => join(dataDir, 'logs', 'autostart.err.log');

/** 没有窗口的控制台：元起的 git、node 这些都落在它里面，不会一个个弹黑框。启动项最多 260 个字符，所以正文放在脚本里。
 *  call 不能省：conhost 会把 /s /c ""…"" 的引号重拼一遍，脚本就不跑了。 */
export const hiddenArgs = (dataDir: string, ...args: string[]) => `--headless cmd.exe /d /c call "${scriptFile(dataDir)}"${args.map((arg) => ` ${arg}`).join('')}`;
export const runValue = (dataDir: string) => `${systemExe('conhost.exe')} ${hiddenArgs(dataDir)}`;

/** 好好退的（0）就完了，崩了等 5 秒再起，和 Mac 上的 launchd 一个脾气；带 once 起的只跑一次。 */
export function writeScript(dataDir: string, env: NodeJS.ProcessEnv): void {
  const word = (text: string) => `"${text.replaceAll('%', '%%')}"`;
  // 带用户名密码的代理地址不落盘。
  const proxies = PROXY_KEYS.filter((key) => key === key.toUpperCase()).flatMap((key) => { const value = env[key]; return value && !/[@"\r\n]/.test(value) ? [`set ${word(`${key}=${value}`)}`] : []; });
  // 装的是安装包就走包里的 yuan.cmd：包里带的 rg 这些工具是它加进 PATH 的。call 会把 % 再展开一遍，得多写一倍。
  const start = `--data-dir ${word(resolve(dataDir))} start`;
  const run = BUNDLED_CLI ? `call ${word(BUNDLED_CLI)} ${start}`.replaceAll('%%', '%%%%') : `${word(process.execPath)} ${word(CORE_ENTRY)} ${start}`;
  const lines = [
    '@echo off', 'chcp 65001 >nul', ...proxies, ':again',
    `${run} >>${word(join(dataDir, 'logs', 'autostart.out.log'))} 2>>${word(logFile(dataDir))}`,
    'if %errorlevel%==0 exit /b 0', `if "%~1"=="once" (>>${word(logFile(dataDir))} echo ${GONE}) & exit /b 1`, `${systemExe('ping.exe')} -n 6 127.0.0.1 >nul`, 'goto again', '',
  ];
  for (const dir of ['run', 'logs']) mkdirSync(join(dataDir, dir), { recursive: true });
  writeFileSync(scriptFile(dataDir), lines.join('\r\n'));
}

/** 在后台起 core。经 PowerShell 的 Start-Process：node 直接起 conhost，它会把 node 给的句柄当成控制台，里面的程序跑不起来。 */
export function startHidden(dataDir: string, ...args: string[]): void {
  const quoted = (text: string) => `'${text.replaceAll("'", "''")}'`;
  const r = powershellSync(`Start-Process -FilePath ${quoted(systemExe('conhost.exe'))} -ArgumentList ${quoted(hiddenArgs(dataDir, ...args))}`);
  if (r.status !== 0) throw new Error(`后台没起来：${r.stderr.trim() || r.error?.message || `退出码 ${String(r.status)}`}`);
}
