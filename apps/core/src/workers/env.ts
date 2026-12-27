import { execFileSync } from 'node:child_process';
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
// 各类子进程能继承的环境变量名只在这里列：名单里没有模型 key 和渠道凭据。
export const PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'] as const;
const SHELL_KEYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'SHELL'] as const;
const CLI_HOME_KEYS = ['CODEX_HOME', 'CLAUDE_CONFIG_DIR'] as const;
export const WORKER_ENV_KEYS = [...SHELL_KEYS, ...CLI_HOME_KEYS, ...PROXY_KEYS, 'NODE_EXTRA_CA_CERTS'] as const;
export const CLI_ENV_KEYS = [...SHELL_KEYS, 'LC_CTYPE', 'TERM', ...PROXY_KEYS, 'NODE_EXTRA_CA_CERTS'] as const;
export const PROBE_ENV_KEYS = [...SHELL_KEYS, ...CLI_HOME_KEYS] as const;
const LOOPBACK_NO_PROXY = ['127.0.0.1', 'localhost', '::1'];
/** 本机回环不走代理：macOS 开系统 SOCKS 代理时，Python websockets（如 agy_acp_server.par）和本地 ToolPort 连 127.0.0.1 不然会拐进代理。 */
export function mergeNoProxy(a?: string, b?: string): string {
  const items = `${a ?? ''},${b ?? ''}`.split(',').map((s) => s.trim()).filter(Boolean);
  for (const host of LOOPBACK_NO_PROXY) if (!items.includes(host)) items.push(host);
  return items.join(',');
}
export function resolveExecutable(command: string, env: NodeJS.ProcessEnv): string {
  const candidates = isAbsolute(command) ? [command] : command.includes('/') ? [] : (env.PATH ?? '').split(':').filter(Boolean).map((p) => join(p, command));
  for (const path of candidates) {
    try { accessSync(path, constants.X_OK); if (statSync(path).isFile()) return realpathSync(path); } catch { /* 尝试下一个 PATH 项。 */ }
  }
  throw new Error('工人 executable 不存在或不可执行');
}
// /usr/bin/git 是 xcrun 垫片，沙盒禁 /var/folders 时每次往 stderr 打假错误，会误导工人（第 70 条）。
// 只插在 /usr/bin 之前：替换垫片，不盖过 Homebrew，也不放宽沙盒。
export function pathWithoutXcrunShim(path: string, developerDir: string | null, exists: (file: string) => boolean = existsSync): string {
  if (!developerDir || !exists(join(developerDir,'usr/bin/git'))) return path;
  const dirs = path.split(':'); const bin = join(developerDir,'usr/bin'); const at = dirs.indexOf('/usr/bin');
  if (at < 0 || dirs.includes(bin)) return path;
  dirs.splice(at,0,bin); return dirs.join(':');
}
let developerDirCache: string | null | undefined;
function developerDir(): string | null {
  if (developerDirCache !== undefined) return developerDirCache;
  // 没装开发者工具时 xcode-select 回非零，不需要换 git。
  try { developerDirCache = process.platform === 'darwin' ? execFileSync('/usr/bin/xcode-select',['-p'],{ encoding: 'utf8', stdio: ['ignore','pipe','ignore'] }).trim() || null : null; } catch { developerDirCache = null; }
  return developerDirCache;
}
// 工人进程只带白名单里的变量：没有任何模型 key 和渠道凭据。
export function baseWorkerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const name of WORKER_ENV_KEYS) if (env[name] !== undefined) result[name] = env[name];
  const noProxy = mergeNoProxy(result.NO_PROXY, result.no_proxy);
  result.NO_PROXY = noProxy;
  result.no_proxy = noProxy;
  if (result.PATH) result.PATH = pathWithoutXcrunShim(result.PATH,developerDir());
  return result;
}
export function buildWorkerEnv(env: NodeJS.ProcessEnv, executable: string, model?: string | null, direct = false): NodeJS.ProcessEnv {
  if (!isAbsolute(executable)) throw new Error('工人 executable 必须为绝对路径');
  const result = baseWorkerEnv(env);
  result.CLAUDE_CODE_EXECUTABLE = executable;
  // 直连对话也关：一轮一个进程，后台的活到收尾就被一起杀掉。
  // 只读命令（如 sleep）Claude Code 不发权限请求，permission-policy 的 run_in_background 拒绝管不到；从源头关掉后台任务。
  result.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '1';
  if (!direct) {
    result.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
    // 不固定的话新模型会把 TodoWrite 换成四个 Task* 工具，工具组随模型变，init 核验就对不上。
    result.CLAUDE_CODE_ENABLE_TASKS = '0';
  }
  if (model) result.ANTHROPIC_MODEL = model;
  return result;
}
