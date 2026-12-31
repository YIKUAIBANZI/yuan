import { constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { shellQuote } from '../command.ts';
import { WorkerSafetyError } from './acp-adapter.ts';
import { npmPlatform, platform } from '../platform/index.ts';
import { WORKER_ENV_KEYS } from './env.ts';
import { PROTECTED_NAMES, tokenizeBash } from './permission-policy.ts';
import type { buildSandboxConfig } from './sandbox.ts';
import { gitLayout, srtSettings } from './sandbox.ts';

// ADR-039：Codex 第二工人。codex-acp 与它依赖的 codex 原生二进制都锁版本；版本不符拒绝开工。
export const CODEX_ACP_NAME = '@agentclientprotocol/codex-acp';
export const CODEX_ACP_VERSION = '2.13.0';
export const CODEX_CLI_VERSION = '0.172.0';
// workers.yaml 里 codex 工人的 executable 只认这个值：用锁定的随包二进制，不用 PATH 上的 codex（Banz 机器上是 0.164，不兼容）。
export const CODEX_BUNDLED = 'bundled';
// 只读模式下 Codex 改文件、联网都要先问；默认 agent 模式会自动放行，所以必须强制。
export const CODEX_MODE = 'read-only';
// open 档不进 srt，但仍保留 read-only 审批回调模式，让每次命令和改文件经过 yuan 统一 PDP（静默放行常规操作，按设置页拦 rm 与地板动作）。
export const CODEX_OPEN_MODE = 'read-only';
// 只放行 Codex 登录与模型服务需要的域名（探针实测：缺 chatgpt.com 就报 workspace routing discovery failed）。
export const CODEX_DOMAINS = ['openai.com', '*.openai.com', 'chatgpt.com', '*.chatgpt.com'];
// 隔离的 CODEX_HOME：不读 Banz 自己的 ~/.codex（那里有插件、MCP、全局 AGENTS.md），也不在数据目录里（数据目录对工人恒拒读）。
export const CODEX_HOME_DIR = '.yuan-codex';
// 凭据存文件（钥匙串在沙盒里读不到）；不配任何 MCP。
export const CODEX_CONFIG_TOML = 'cli_auth_credentials_store = "file"\n';

const PLATFORM: Record<string, { pkg: string; triple: string; bin: string }> = {
  'darwin-arm64': { pkg: '@openai/codex-darwin-arm64', triple: 'aarch64-apple-darwin', bin: 'codex' },
  'darwin-x64': { pkg: '@openai/codex-darwin-x64', triple: 'x86_64-apple-darwin', bin: 'codex' },
  'win32-x64': { pkg: '@openai/codex-win32-x64', triple: 'x86_64-pc-windows-msvc', bin: 'codex.exe' },
  'win32-arm64': { pkg: '@openai/codex-win32-arm64', triple: 'aarch64-pc-windows-msvc', bin: 'codex.exe' },
};
const pkgVersion = (file: string): unknown => (JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown }).version;
export type CodexInstall = { entry: string; acpDir: string; binary: string; vendorDir: string; acpVersion: string; cliVersion: string };
// 解析锁定版本的 codex-acp 入口和 codex 原生二进制；任何一处对不上就拒绝（fail closed）。
export function codexInstall(): CodexInstall {
  try {
    const require = createRequire(import.meta.url);
    const acpPkg = realpathSync(require.resolve(`${CODEX_ACP_NAME}/package.json`));
    const acpVersion = pkgVersion(acpPkg);
    if (acpVersion !== CODEX_ACP_VERSION) throw new Error(`codex-acp 版本 ${String(acpVersion)} 不是 ${CODEX_ACP_VERSION}`);
    const build = PLATFORM[npmPlatform];
    if (!build) throw new Error(`不支持的平台 ${npmPlatform}`);
    const fromAcp = createRequire(acpPkg);
    const cliVersion = pkgVersion(realpathSync(fromAcp.resolve('@openai/codex/package.json')));
    const vendorPkg = realpathSync(createRequire(fromAcp.resolve('@openai/codex/package.json')).resolve(`${build.pkg}/package.json`));
    const vendorVersion = pkgVersion(vendorPkg);
    if (cliVersion !== CODEX_CLI_VERSION || vendorVersion !== `${CODEX_CLI_VERSION}-${npmPlatform}`) throw new Error(`codex 版本 ${String(cliVersion)}/${String(vendorVersion)} 不是 ${CODEX_CLI_VERSION}`);
    const vendorDir = join(dirname(vendorPkg), 'vendor', build.triple);
    const binary = realpathSync(join(vendorDir, 'bin', build.bin));
    const acpDir = dirname(acpPkg);
    const entry = realpathSync(join(acpDir, 'dist', 'index.js'));
    return { entry, acpDir, binary, vendorDir: realpathSync(vendorDir), acpVersion: CODEX_ACP_VERSION, cliVersion: CODEX_CLI_VERSION };
  } catch (error) { throw new WorkerSafetyError('找不到锁定版本的 Codex 工人', { cause: error }); }
}
export function codexHome(home: string): string { return join(home, CODEX_HOME_DIR); }
/** 主人自己的 Codex 目录：直连对话用它，全局规则、MCP、插件、默认模型和登录都跟终端里一样。元只借用，不往里写配置。 */
export function ownCodexHome(home: string): string { return join(home, '.codex'); }
// 每次开工把 config.toml 写回固定内容：谁改过都被覆盖（MCP、沙盒、审批设置不会从这里混进来）。
export function ensureCodexHome(home: string): string {
  const dir = codexHome(home);
  try {
    try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
    const st = lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink() || !platform.files.privateTo(st)) throw new Error('CODEX_HOME 必须是当前用户的真目录且只有本人可读写');
    const file = join(dir, 'config.toml');
    let current: string | undefined;
    try { const f = lstatSync(file); if (f.isFile() && !f.isSymbolicLink()) current = readFileSync(file, 'utf8'); } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error; }
    if (current !== CODEX_CONFIG_TOML) {
      const tmp = join(dir, `.config.toml.${process.pid}`);
      writeFileSync(tmp, CODEX_CONFIG_TOML, { flag: 'w', mode: 0o600 });
      platform.files.rename(tmp, file);
    }
    return realpathSync(dir);
  } catch (error) { if (error instanceof WorkerSafetyError) throw error; throw new WorkerSafetyError('无法准备 Codex 工人目录', { cause: error }); }
}
export function codexLoggedIn(home: string): boolean { return existsSync(join(codexHome(home), 'auth.json')); }
// web_search 由 OpenAI 服务端执行，不走本机网络；关 multi_agent 是因为再起子 agent 花费翻倍、core 管不到。
// 工人在后台干活，质量比快要紧：不设就跟模型默认档（gpt-6.1-sol 是 low）。实测换模型后档位不变。
export const CODEX_CONFIG = { web_search: 'live', model_reasoning_effort: 'high', features: { multi_agent: false } };
// 登录 shell 和 shell 快照都会跑 /etc/zprofile 的 path_helper，把命令垫片挪到 /usr/bin 后面；open 档两个都关。
export const CODEX_OPEN_CONFIG = { ...CODEX_CONFIG, allow_login_shell: false, features: { ...CODEX_CONFIG.features, shell_snapshot: false } };
// 直连对话跟主人自己的 config.toml 走，只盖垫片离不开的这两项。
export const CODEX_DIRECT_CONFIG = { allow_login_shell: false, features: { shell_snapshot: false } };
// Codex 进程的 env：白名单（不带 CLAUDE_CONFIG_DIR，CODEX_HOME 由 core 指定，不继承 Banz 的），不带任何模型 API key。
export function buildCodexEnv(env: NodeJS.ProcessEnv, install: CodexInstall, home: string, ticketEnv: Record<string, string>, open = false, model?: string | null, effort?: string | null, direct = false): Record<string, string> {
  const result: Record<string, string> = {};
  for (const name of WORKER_ENV_KEYS) if (name !== 'CLAUDE_CONFIG_DIR' && name !== 'CODEX_HOME' && env[name] !== undefined) result[name] = env[name] as string;
  Object.assign(result, ticketEnv);
  result.CODEX_HOME = home;
  result.CODEX_PATH = install.binary;
  result.INITIAL_AGENT_MODE = open ? CODEX_OPEN_MODE : CODEX_MODE;
  result.NO_BROWSER = '1';
  // codex-acp 启动时读它并进传给 codex 的配置，不用动几个工人共用的 config.toml。
  // 模型也放这里：续做时会话一接上就是配置的模型；只靠之后的 setConfigOption，Codex 会先按自己的默认模型接上并警告换了模型。
  // 派工点名的档位同理，盖掉默认的 high。
  result.CODEX_CONFIG = JSON.stringify({ ...(direct ? CODEX_DIRECT_CONFIG : open ? CODEX_OPEN_CONFIG : CODEX_CONFIG), ...(model && { model }), ...(effort && { model_reasoning_effort: effort }) });
  // 探针实测：没有它 Codex 在 srt 代理后 TLS 握手失败。
  if (existsSync('/etc/ssl/cert.pem')) result.SSL_CERT_FILE = '/etc/ssl/cert.pem';
  for (const key of Object.keys(result)) if (/_API_KEY$|_AUTH_TOKEN$/i.test(key)) Reflect.deleteProperty(result, key);
  return result;
}
// Claude 工人只把 Bash 放进沙盒；Codex 进程整个包进 srt。在通用规则上只加：Codex 域名、CODEX_HOME 读写、锁定包只读。
// 第 354 条：worktree 的 index 和 HEAD 锁在主仓库 .git/worktrees/<票>/，对象在 .git/objects，本票分支的 ref 和 reflog 也在主仓库。
// Claude 工人只有 Bash 进沙盒，Codex 整个进程在 srt 里，不放行这几处就 git add/commit 不了。只放行本票这几处；
// 其他分支、tags、packed-refs、主仓库 HEAD、别的 worktree、admin 下的 gitdir/commondir/config.worktree 仍由通用规则 denyWrite 拦。
export function codexGitWritePaths(worktree: string): string[] {
  const { common, admin } = gitLayout(worktree, worktree);
  const head = readFileSync(join(admin, 'HEAD'), 'utf8').trim();
  if (!/^ref: refs\/heads\/[^\s]+$/.test(head) || head.includes('..')) throw new WorkerSafetyError('worktree HEAD 不在本票分支上');
  const ref = head.slice(5);
  return [admin, join(common, 'objects'), join(common, ref), `${join(common, ref)}.lock`, join(common, 'logs', ref)];
}
// toolPort：这张票给了外部工具时，Codex 在沙盒里起的桥要读得到桥脚本、连得上本票的 socket。
export function codexSrtSettings(config: ReturnType<typeof buildSandboxConfig>, worktree: string, home: string, install: CodexInstall, gitWrite: string[] = [], toolPort?: { socket: string; bridge: string }) {
  const base = srtSettings(config);
  return {
    network: { ...base.network, allowedDomains: [...base.network.allowedDomains, ...CODEX_DOMAINS], ...(toolPort && { allowUnixSockets: [toolPort.socket] }) },
    filesystem: {
      ...base.filesystem,
      allowRead: [...base.filesystem.allowRead, home, install.acpDir, install.vendorDir, ...(toolPort ? [toolPort.bridge] : [])],
      allowWrite: [...base.filesystem.allowWrite, home, ...gitWrite],
      denyWrite: [...base.filesystem.denyWrite, ...PROTECTED_NAMES.map((name) => join(worktree, name))],
    },
  };
}
export async function writeCodexSettings(dataDir: string, name: string, settings: unknown, prefix = 'codex'): Promise<string> {
  if (!/^[-a-zA-Z0-9_]+$/.test(name)) throw new WorkerSafetyError('无效的沙盒配置名');
  const dir = join(dataDir, 'sandbox'); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${prefix}-${name}.json`);
  const fd = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | platform.files.noFollow, 0o600);
  try { await fd.chmod(0o600); await fd.writeFile(JSON.stringify(settings)); } finally { await fd.close(); }
  return file;
}
export function srtCli(): string {
  return join(dirname(createRequire(import.meta.url).resolve('@anthropic-ai/sandbox-runtime/package.json')), 'dist/cli.js');
}
export function codexCommand(settingsFile: string | null, install: CodexInstall): { command: string; args: string[] } {
  if (settingsFile === null) return { command: process.execPath, args: [install.entry] };
  return { command: process.execPath, args: [srtCli(), '--settings', settingsFile, '-c', `${shellQuote(process.execPath)} ${shellQuote(install.entry)}`] };
}
/** 直连对话里 Codex 要调的外部工具。审批请求只带 toolCallId，是哪个工具、什么参数在它前面那条 tool_call 里。 */
export type CodexMcpCall = { name: string; args: Record<string, unknown> };
// 把 Codex 的权限请求翻译成 permission-policy 认识的形状；认不出来的一律变成未知工具（被拒）。原请求保留在 codex_request 里。
export function normalizeCodexPermission(params: unknown, cwd: string, open = false, mcp?: CodexMcpCall): unknown {
  const p = (params && typeof params === 'object' ? params : {}) as { toolCall?: Record<string, unknown> };
  const call = p.toolCall ?? {};
  const raw = (call.rawInput && typeof call.rawInput === 'object' && !Array.isArray(call.rawInput) ? call.rawInput : {}) as Record<string, unknown>;
  const unknown = { ...p, toolCall: { name: 'CodexUnknown', rawInput: {} }, codex_request: call };
  // codex-acp 2.5.0 的 MCP 工具审批在顶层 _meta 打标；Codex 只配了元的桥这一台 MCP，白名单和审批在桥那头。
  // 直连对话带的是主人自己的 MCP，不是元的桥：去掉这个标，按外部工具走权限策略。
  if (mcp) return { ...p, _meta: {}, toolCall: { name: mcp.name, rawInput: mcp.args }, codex_request: call };
  if ((params as { _meta?: { is_mcp_tool_approval?: unknown } } | null)?._meta?.is_mcp_tool_approval === true) {
    // 对不上前面那条 tool_call 时，codex-acp 单独起一个请求，服务名写在 rawInput.serverName 里，工具名没有。
    if ((raw.serverName ?? 'yuan') !== 'yuan') return { ...p, _meta: {}, toolCall: { name: `mcp__${String(raw.serverName)}__未知`, rawInput: raw }, codex_request: call };
    return { ...p, toolCall: { name: 'mcp__yuan__codex', rawInput: {} }, codex_request: call };
  }
  let root: string;
  // 认不出的目录和命令一律按未知请求交给权限策略拒。
  try { root = realpathSync(cwd); } catch { return unknown; }
  // codex-acp 只在命令还没以 tool_call 宣告过时带 kind=execute；已宣告的请求不带 kind，但 rawInput.command 仍在。
  if (call.kind === 'execute' || (call.kind === undefined && typeof raw.command === 'string')) {
    // 联网请求（url）和额外权限（additionalPermissions）在沙盒档拒绝；open 档只要求 command 存在。
    if (typeof raw.command !== 'string') return unknown;
    if (!open && ('url' in raw || 'additionalPermissions' in raw || Object.keys(raw).some(k => k !== 'command' && k !== 'cwd'))) return unknown;
    if (!open && raw.cwd !== undefined) { try { if (typeof raw.cwd !== 'string' || realpathSync(raw.cwd) !== root) return unknown; } catch { return unknown; } }
    const cmdCwd = typeof raw.cwd === 'string' ? raw.cwd : cwd;
    return { ...p, toolCall: { name: 'Bash', kind: 'execute', rawInput: { command: unwrapShellScript(raw.command), cwd: cmdCwd } }, codex_request: call };
  }
  if (call.kind === 'edit') {
    const locations = Array.isArray(call.locations) ? call.locations : [];
    const paths = locations.map(l => (l && typeof l === 'object' ? (l as { path?: unknown }).path : undefined));
    if (!paths.length || !paths.every((x): x is string => typeof x === 'string' && x.length > 0)) return unknown;
    return { ...p, toolCall: { name: 'Edit', kind: 'edit', rawInput: { file_paths: paths } }, codex_request: call };
  }
  return unknown;
}
// 第 352 条：脚本里带单引号时，codex-acp 去掉 `zsh -lc` 后留下的是整段带引号的脚本（实测 `"git grep -n '"'^'"' -- AGENTS.md"`），
// 按 shell 规则只拆得出一个词。这个词就是 zsh -lc 真正执行的脚本，拆一层后照常过白名单；拆不开或拆完不是单个词就原样交给策略。
export function unwrapShellScript(command: string): string {
  // 解析不了就原样交给权限策略判。
  try { const [only, ...rest] = tokenizeBash(command); return only !== undefined && !rest.length && only !== command && /\s/.test(only) ? only : command; } catch { return command; }
}
// 有 decline（拒绝但本轮继续）就选它；否则退到第一个 reject_once（Codex 的 cancel 会结束本轮）。
export function rejectOption(options: { optionId: string; kind: string }[]): string | undefined {
  return (options.find(o => o.kind === 'reject_once' && o.optionId.toLowerCase() === 'decline') ?? options.find(o => o.kind === 'reject_once'))?.optionId;
}
