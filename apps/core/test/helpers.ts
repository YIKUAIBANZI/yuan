import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { dump } from 'js-yaml';
import { platform } from '../src/platform/index.ts';
import { createPairCode } from '../src/pairing.ts';
import { initDataDir } from '../src/init.ts';
import { loadConfig, watchdogSchema } from '../src/config.ts';
import type { Config } from '../src/config.ts';
import type { RunSecurity } from '../src/secrets.ts';
import type { Live } from '../src/settings/store.ts';
import { workersSchema, type WorkersRegistry } from '../src/workers/registry.ts';
import type Database from 'better-sqlite3';
import { SLOW } from './slow.ts';

/** 要在里面建 unix socket 的目录：和真票目录一样短。macOS 的 socket 路径上限 104 字节，os.tmpdir() 下面放不下。 */
export const shortTmp = (): string => realpathSync(mkdtempSync(join(process.env.YUAN_TEST_TICKET_TMP_ROOT ?? '/tmp', 'yuan-t-')));
/** 在 root 下按相对路径写几个小文件，缺的目录一起建。 */
export function putFiles(root: string, ...rels: string[]): void {
  for (const rel of rels) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), 'x'); }
}
export function testConfig(dataDir: string, baseUrl: string) {
  initDataDir(dataDir);
  const file = join(dataDir, 'config/yuan.yaml');
  const config = loadConfig(file);
  // 测试中的日期和流水都按 +08:00 构造，不能继承 CI/宿主机的时区。
  config.timezone = 'Asia/Shanghai';
  config.providers.local = { base_url: baseUrl, api: 'openai-completions', key: { source: 'env', name: 'YUAN_TEST_KEY' } };
  config.models.router = { provider: 'local', model: 'deepseek-flash', thinking: 'off' };
  // 三家搜索都指向关着的端口、key 走没设的环境变量，测试永远碰不到钥匙串和真网络。
  const search = (name: string) => ({ base_url: 'http://127.0.0.1:9', key: { source: 'env' as const, name } });
  config.search = { brave: search('YUAN_BRAVE_KEY'), tavily: search('YUAN_TAVILY_KEY'), deepseek: search('YUAN_DEEPSEEK_SEARCH_KEY') };
  writeFileSync(file, dump(config));
  return config;
}
/** 看板接口要的运行中配置：工人表和看门狗用空的。 */
export function testLive(config: Config): Live {
  return { config, workers: workersSchema.parse({ workers: {}, bash_allow: [], sandbox: false }), watchdog: watchdogSchema.parse({}) };
}
/** 内存里的钥匙串，照 security 命令的形状应答：测试不碰真钥匙串。 */
export function fakeKeychain() {
  const items = new Map<string, string>();
  const runSecurity: RunSecurity = (_command, args, _env, input) => {
    if (args[0] === '-i') {
      const m = /-s (\S+) -a (\S+) -w "(.*)"$/.exec((input ?? '').split('\n')[0] ?? '');
      if (m) items.set(`${m[1]}/${m[2]}`, m[3] as string);
      return { status: 0, stdout: '' };
    }
    const at = `${args[args.indexOf('-s') + 1]}/${args[args.indexOf('-a') + 1]}`;
    if (args[0] === 'delete-generic-password') { items.delete(at); return { status: 0, stdout: '' }; }
    const value = items.get(at);
    return value === undefined ? { status: 44, stdout: '' } : { status: 0, stdout: `${value}\n` };
  };
  return { items, runSecurity };
}
export function saveConfig(dataDir: string, config: ReturnType<typeof loadConfig>) {
  writeFileSync(join(dataDir, 'config/yuan.yaml'), dump(config));
}
// 起真进程的测试在忙机器和 CI 上常过 5 秒；等到就走，放宽只影响真失败时多等。
export async function waitFor(check: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms * SLOW;
  while (!await check()) {
    if (Date.now() > end) throw new Error('等待测试条件超时');
    await delay(10);
  }
}
export function jsonLines(file: string): Record<string, unknown>[] {
  return readFileSync(file, 'utf8').trim().split('\n').map((s) => JSON.parse(s) as Record<string, unknown>);
}

export function present<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('测试前提缺失');
  return value;
}

// 可注入 app.request，进程内测试与真实 HTTP 共用配对和请求头规则。
export async function boardClient(dataDir: string, port: number, send: (url: string, init?: RequestInit) => Response | Promise<Response> = fetch) {
  const { code } = createPairCode(dataDir); const base = `http://yuan.localhost:${port}`;
  const response = await send(`${base}/api/pair`, { method: 'POST', headers: { Origin: base, Host: `yuan.localhost:${port}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
  if (response.status !== 200) throw new Error(`测试配对失败：${response.status}`);
  const cookie = present(response.headers.get('set-cookie')).split(';')[0] ?? '';
  return (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers); headers.set('Cookie', cookie); headers.set('Host', `yuan.localhost:${port}`);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(init.method?.toUpperCase() ?? 'GET')) headers.set('Origin', base);
    return send(`${base}${path}`, { ...init, headers });
  };
}

/** 工人表平时由模型页连着的提供方现算（start.ts 装的 getter）；直接测 runner、元的单测用这张固定的。 */
export function testWorkers(workers: WorkersRegistry['workers'], rest: Record<string, unknown> = {}): WorkersRegistry {
  const registry = workersSchema.parse({ bash_allow: [], ...rest });
  registry.workers = workers;
  // 和 loadWorkers 一样：没有沙盒的系统上一律放开档。
  registry.sandbox = registry.sandbox && platform.info.can.sandbox;
  return registry;
}
/** createCore 起的元：模型页次序里有这几家（没停用），工人表就有它们；claude 当工人叫 claude-code。 */
export function connectProviders(db: Database.Database, ids: string[]): void {
  const insert = db.prepare('INSERT OR IGNORE INTO brain_order(brain, position) VALUES (?, (SELECT COALESCE(MAX(position), -1) + 1 FROM brain_order))');
  for (const id of ids) insert.run(id);
}

/** 放一个假命令进 dir，body 是 sh 脚本，回元按名字找到的那个文件。Windows 上多一份 .cmd，转给 Git 的 sh 跑同一份脚本。 */
export function fakeCommand(dir: string, name: string, body = ''): string {
  const script = join(dir, name);
  writeFileSync(script, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  chmodSync(script, 0o755);
  if (platform.info.os !== 'windows') return script;
  writeFileSync(`${script}.cmd`, `@"${platform.shell.sh()}" "%~dp0${name}" %*\r\n`);
  return `${script}.cmd`;
}
/** 等 Windows 的助手热好。元一启动就热它，测试进程是冷的：头一两秒里起的后代进不了 Job，停不干净也停得慢。 */
export const warmed = async (): Promise<void> => {
  if (platform.info.os === 'windows') await platform.proc.terminate(platform.proc.startGroup(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'pipe'] }).pid as number);
};
/** 本机 PATH 上有没有这个命令：测试机缺的工具靠它跳过。 */
export const hasCommand = (name: string): boolean => platform.shell.find(name, (process.env.PATH ?? '').split(delimiter)) !== undefined;
/** 跑一个 sh 脚本文件用的命令和参数：Mac 直接执行，Windows 上没后缀的脚本起不了，交给 Git 的 sh。 */
export const scriptCommand = (file: string, args: string[]): [string, string[]] =>
  platform.info.os === 'windows' ? [platform.shell.sh(), [file, ...args]] : [file, args];
/** 只带 PATH 里这几个目录（加系统自带命令）的 sh 环境。Windows 上再带上没有就跑不起来的系统变量。 */
export function shEnv(dirs: string[], env: Record<string, string> = {}): NodeJS.ProcessEnv {
  const system = platform.info.os === 'windows'
    ? [dirname(platform.shell.sh()), dirname(platform.shell.find('git', (process.env.PATH ?? '').split(delimiter)) as string)]
    : ['/usr/bin', '/bin'];
  const needed = platform.shell.envKeys.flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]] as const]));
  return platform.shell.env({ ...Object.fromEntries(needed), PATH: [...dirs, ...system].join(delimiter), ...env });
}
/** 安装包里「能直接跑的文件」：Mac 是带 shebang 的脚本，Windows 上是 .cmd。 */
export const EXE = platform.info.os === 'windows' ? '.cmd' : '';
/** 那个文件的内容：windows、其他系统各给一份。 */
export const script = (sh: string, cmd: string): string => (platform.info.os === 'windows' ? `@${cmd}\r\n` : `#!/bin/sh\n${sh}\n`);
/** 把 src 目录里的东西打成 tgz 或 zip。 */
export function pack(src: string, out: string): void {
  const zip = out.endsWith('.zip');
  if (platform.info.os === 'windows') execFileSync(join(process.env.SystemRoot as string, 'System32', 'tar.exe'), [...(zip ? ['-a', '-cf'] : ['-czf']), out, '-C', src, '.']);
  else if (zip) execFileSync('zip', ['-qr', out, '.'], { cwd: src });
  else execFileSync('/usr/bin/tar', ['-czf', out, '-C', src, '.']);
}

/** 机器上在跑的进程的命令行。 */
export function commandLines(): string[] {
  const [file, args] = platform.info.os === 'windows'
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }']]
    : ['/bin/ps', ['-axo', 'command']];
  return execFileSync(file, args as string[], { encoding: 'utf8' }).split(/\r?\n/);
}

/** 各家浏览器：Mac 上的应用名和数据目录，Windows 上的厂商目录和程序名。 */
const BROWSER_APPS: Record<string, { data: string; dir: string; exe: string }> = {
  'Google Chrome': { data: 'Google/Chrome', dir: 'Google/Chrome', exe: 'chrome.exe' },
  'Google Chrome Beta': { data: 'Google/Chrome Beta', dir: 'Google/Chrome Beta', exe: 'chrome.exe' },
  'Microsoft Edge': { data: 'Microsoft Edge', dir: 'Microsoft/Edge', exe: 'msedge.exe' },
  'Brave Browser': { data: 'BraveSoftware/Brave-Browser', dir: 'BraveSoftware/Brave-Browser', exe: 'brave.exe' },
  Vivaldi: { data: 'Vivaldi', dir: 'Vivaldi', exe: 'vivaldi.exe' },
};
const windows = () => platform.info.os === 'windows';
/** 扫描结果里的应用：Mac 上是应用名，Windows 上是程序路径。 */
export function browserApp(home: string, app: string): string {
  const { dir, exe } = BROWSER_APPS[app] as { dir: string; exe: string };
  return windows() ? join(home, 'AppData', 'Local', dir, 'Application', exe) : app;
}
export const browserBundle = (mac: string): string => windows() ? '' : mac;
/** 在假 home 里按这个系统的摆法装上几家浏览器；回「某家的 Local State 在哪」。 */
export function installBrowsers(home: string, apps: readonly string[]): (data: string) => string {
  for (const app of apps) {
    if (!windows()) { mkdirSync(join(home, 'Applications', `${app}.app`), { recursive: true }); continue; }
    const exe = browserApp(home, app);
    mkdirSync(dirname(exe), { recursive: true }); writeFileSync(exe, '');
  }
  return (data) => {
    if (!windows()) return join(home, 'Library/Application Support', data, 'Local State');
    const dir = Object.values(BROWSER_APPS).find((b) => b.data === data)?.dir as string;
    return join(home, 'AppData', 'Local', dir, 'User Data', 'Local State');
  };
}
