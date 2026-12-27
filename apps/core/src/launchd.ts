import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROXY_KEYS } from './workers/env.ts';

// SPEC §5.8：LaunchAgent（登录后自启），不做 LaunchDaemon。路径全部按本机生成，不写死（SPEC §5.9）。
export const LAUNCHD_LABEL = 'com.banz.yuan-core';
export const PLIST_TEMPLATE = fileURLToPath(new URL('../../../ops/launchd/com.banz.yuan-core.plist.template', import.meta.url));
export const CORE_ENTRY = fileURLToPath(new URL('../bin/yuan.mjs', import.meta.url));
const APP_CLI = fileURLToPath(new URL('../../../yuan', import.meta.url));
/** 装在元.app 里的那份（release.sh 打的）才有的启动脚本，用包里带的 node；从源码跑时是 null。 */
export const BUNDLED_CLI = existsSync(APP_CLI) ? APP_CLI : null;
// launchd 下没有登录 shell 的 PATH：显式写入当前 PATH 的绝对路径部分，再补系统目录。
const SYSTEM_PATH = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
// 只带代理设置，让 launchd 下的出网方式和在终端里跑一致；任何 key、token 都不进 plist。

export function plistFile(home: string, label = LAUNCHD_LABEL): string { return join(home, 'Library/LaunchAgents', `${label}.plist`); }
export function validLabel(label: string): boolean { return /^[A-Za-z0-9][A-Za-z0-9.-]{0,120}$/.test(label); }
const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
function executable(file: string): boolean {
  try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; }
}
export function launchdPath(path: string | undefined): string {
  const dirs = (path ?? '').split(delimiter).filter(d => d !== '' && isAbsolute(d) && !d.includes('~'));
  return [...new Set([...dirs, ...SYSTEM_PATH])].join(':');
}
// 优先用 PATH 上指向同一个 node 的稳定入口（如 /opt/homebrew/bin/node），升级 node 后 plist 不会指向已删的版本目录。
export function stableNode(execPath: string, path: string): string {
  let real: string;
  try { real = realpathSync(execPath); } catch { return execPath; }
  for (const dir of path.split(':')) {
    const candidate = join(dir, 'node');
    try { if (executable(candidate) && realpathSync(candidate) === real) return candidate; } catch { /* 下一个 */ }
  }
  return execPath;
}
export function plistEnv(env: NodeJS.ProcessEnv, home: string): { env: Record<string, string>; skipped: string[] } {
  const result: Record<string, string> = { PATH: launchdPath(env.PATH), HOME: home };
  const skipped: string[] = [];
  if (env.LANG && /^[A-Za-z0-9_.@-]+$/.test(env.LANG)) result.LANG = env.LANG;
  for (const key of PROXY_KEYS) {
    const value = env[key];
    if (value === undefined || value === '') continue;
    // 带用户名密码的代理地址不写进 plist 文件；带 ~ 的值 launchd 不展开。
    if (value.includes('@') || value.includes('~') || /[\r\n]/.test(value)) { skipped.push(key); continue; }
    result[key] = value;
  }
  return { env: result, skipped };
}
export type PlistInput = { label: string; node: string; entry: string; dataDir: string; env: Record<string, string> };
export function renderPlist(input: PlistInput, template = readFileSync(PLIST_TEMPLATE, 'utf8')): string {
  if (!validLabel(input.label)) throw new Error('launchd 标签无效');
  // 没拖出来就打开的 app，系统会挪到随机的只读位置跑；从 dmg 里直接开的，推出后路径也没了。写进 plist 下次登录就起不来。
  if (/\/AppTranslocation\/|^\/Volumes\/元/.test(input.entry)) throw new Error('先把元拖进「应用程序」再打开，才能开机自启');
  for (const [name, value] of [['node', input.node], ['入口', input.entry], ['数据目录', input.dataDir], ['HOME', input.env.HOME ?? '']] as const) {
    if (!isAbsolute(value) || value.includes('~') || /[\r\n]/.test(value)) throw new Error(`${name} 必须是不含 ~ 的绝对路径`);
  }
  if (!input.env.PATH || input.env.PATH.split(':').some(d => !isAbsolute(d) || d.includes('~'))) throw new Error('PATH 只能包含绝对路径');
  for (const [key, value] of Object.entries(input.env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || value.includes('~') || /[\r\n]/.test(value)) throw new Error(`环境变量 ${key} 无效`);
  }
  const env = Object.entries(input.env).map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`).join('\n');
  const values: Record<string, string> = { LABEL: input.label, NODE: input.node, ENTRY: input.entry, DATA_DIR: input.dataDir, LOG_DIR: join(input.dataDir, 'logs') };
  let out = template.replace('{{ENV}}', env);
  for (const [key, value] of Object.entries(values)) out = out.replaceAll(`{{${key}}}`, xml(value));
  if (out.includes('{{')) throw new Error('plist 模板里还有没替换的占位符');
  return out;
}
