// 元认得的本机 agent：命令名、怎么连、没登录时让主人跑哪条命令。看板上「找到的」「连上的」都从这张表来。
// 表里的第三方只收装进 PATH 的可执行文件和它自己的 ACP 参数；每行注明参数出处。主人自己加的（填命令或从 ACP 登记处加）另存在设置里，见 AddedAgent。
import { statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import type Database from 'better-sqlite3';
import type { BrainId, BrainTransport } from '@yuan/shared';
import { getSetting } from '../../settings/store.ts';
import { codexInstall } from '../../workers/codex.ts';
import { AcpBrain } from './acp.ts';
import { linkModeOf } from './chain.ts';
import { ClaudeCodeBrain, type CliBrainOptions } from './claude.ts';
import { CodexBrain } from './codex.ts';
import { DualBrain } from './dual.ts';
import { PiBrain } from './pi.ts';
import type { BrainProvider } from './types.ts';

/** args：ACP 那条路的参数（Claude、Codex 走仓库里锁定的官方适配器，不用）；env：agent 自己要求的，多是关自动更新。
 * registry：它在 ACP 登记处的 id，图标按它取。 */
export type Agent = { id: BrainId; label: string; command: string; login: string; transports: BrainTransport[]; args?: string[]; env?: Record<string, string>;
  registry?: string };
/** 主人自己加的 agent（设置键 brain.agents）。command 是可执行文件的绝对路径；typed：填命令加的，主人填的那条原样；registry：从登记处加的，钉着的版本。 */
export type AddedAgent = { id: BrainId; label: string; command: string; args: string[]; env?: Record<string, string>; typed?: string;
  registry?: { id: string; version: string } };
// 「ACP 注册表」指 https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json（v1.0.0），命令名取自各包 npm 的 bin。
export const AGENTS: Agent[] = [
  // 原生：claude stream-json（claude.ts），ACP：@agentclientprotocol/claude-agent-acp。
  { id: 'claude', registry: 'claude-acp', label: 'Claude', command: 'claude', login: 'claude', transports: ['native', 'acp'] },
  // 原生：codex app-server（codex.ts），ACP：@agentclientprotocol/codex-acp。
  { id: 'codex', registry: 'codex-acp', label: 'Codex', command: 'codex', login: 'codex login', transports: ['native', 'acp'] },
  // 原生：pi --mode rpc（pi.ts）。
  { id: 'pi', registry: 'pi-acp', label: 'Pi', command: 'pi', login: 'pi', transports: ['native'] },
  // 本机 `hermes --help` 列出 acp 子命令；https://hermes-agent.nousresearch.com/docs/user-guide/features/acp，配模型用 hermes model。
  { id: 'hermes', label: 'Hermes', command: 'hermes', login: 'hermes model', transports: ['acp'], args: ['acp'] },
  // oh-my-pi README（https://github.com/can1357/oh-my-pi）：omp acp；登录在它的界面里 /login。
  { id: 'omp', label: 'oh-my-pi', command: 'omp', login: 'omp', transports: ['acp'], args: ['acp'] },
  // ACP 注册表 gemini：@google/gemini-cli --acp。
  { id: 'gemini', registry: 'gemini', label: 'Gemini CLI', command: 'gemini', login: 'gemini', transports: ['acp'], args: ['--acp'] },
  // 官方文档 https://antigravity.google/docs/cli/acp ：命令 agy，`agy acp` 起 ACP 服务（协议 1，stdio）；
  // --process-per-session 是文档写明的「编辑器配了 HTTP MCP 时必须带」，元的工具正是这么挂的。登录跑一次 agy。
  { id: 'antigravity', registry: 'antigravity-acp', label: 'Antigravity', command: 'agy', login: 'agy', transports: ['acp'], args: ['acp', '--process-per-session'] },
  // ACP 注册表 github-copilot-cli：@github/copilot --acp。
  { id: 'copilot', registry: 'github-copilot-cli', label: 'GitHub Copilot', command: 'copilot', login: 'copilot', transports: ['acp'], args: ['--acp'] },
  // ACP 注册表 cursor：cursor-agent acp。
  { id: 'cursor-agent', registry: 'cursor', label: 'Cursor', command: 'cursor-agent', login: 'cursor-agent login', transports: ['acp'], args: ['acp'] },
  // ACP 注册表 opencode：opencode acp。
  { id: 'opencode', registry: 'opencode', label: 'OpenCode', command: 'opencode', login: 'opencode auth login', transports: ['acp'], args: ['acp'] },
  // ACP 注册表 kilo：@kilocode/cli acp。
  { id: 'kilo', registry: 'kilo', label: 'Kilo', command: 'kilo', login: 'kilo', transports: ['acp'], args: ['acp'] },
  // ACP 注册表 goose：goose acp；配模型用 goose configure。
  { id: 'goose', registry: 'goose', label: 'goose', command: 'goose', login: 'goose configure', transports: ['acp'], args: ['acp'] },
  // ACP 注册表 kimi / kimi-code：两个包的命令都是 kimi，都是 kimi acp。
  { id: 'kimi', registry: 'kimi-code', label: 'Kimi', command: 'kimi', login: 'kimi', transports: ['acp'], args: ['acp'] },
  // ACP 注册表 qwen-code：@qwen-code/qwen-code --acp --experimental-skills。
  { id: 'qwen', registry: 'qwen-code', label: 'Qwen Code', command: 'qwen', login: 'qwen', transports: ['acp'], args: ['--acp', '--experimental-skills'] },
  // ACP 注册表 qoder：@qoder-ai/qodercli --acp。
  { id: 'qodercli', registry: 'qoder', label: 'Qoder', command: 'qodercli', login: 'qodercli', transports: ['acp'], args: ['--acp'] },
  // ACP 注册表 codebuddy-code：@tencent-ai/codebuddy-code --acp，命令 codebuddy。
  { id: 'codebuddy', registry: 'codebuddy-code', label: 'CodeBuddy', command: 'codebuddy', login: 'codebuddy', transports: ['acp'], args: ['--acp'] },
  // ACP 注册表 auggie：@augmentcode/auggie --acp，环境变量照注册表关自动更新。
  { id: 'auggie', registry: 'auggie', label: 'Auggie', command: 'auggie', login: 'auggie login', transports: ['acp'], args: ['--acp'], env: { AUGMENT_DISABLE_AUTO_UPDATE: '1' } },
  // ACP 注册表 factory-droid：droid exec --output-format acp-daemon，环境变量照注册表关自动更新。
  { id: 'droid', registry: 'factory-droid', label: 'Droid', command: 'droid', login: 'droid', transports: ['acp'], args: ['exec', '--output-format', 'acp-daemon'],
    env: { DROID_DISABLE_AUTO_UPDATE: 'true', FACTORY_DROID_AUTO_UPDATE_ENABLED: 'false' } },
  // ACP 注册表 cline：cline --acp。
  { id: 'cline', registry: 'cline', label: 'Cline', command: 'cline', login: 'cline', transports: ['acp'], args: ['--acp'] },
  // ACP 注册表 devin：devin acp。
  { id: 'devin', registry: 'devin', label: 'Devin', command: 'devin', login: 'devin', transports: ['acp'], args: ['acp'] },
  // ACP 注册表 kiro：kiro-cli acp。
  { id: 'kiro-cli', registry: 'kiro', label: 'Kiro', command: 'kiro-cli', login: 'kiro-cli login', transports: ['acp'], args: ['acp'] },
  // 本机 `openclaw --help`（2026.9.8）列出 `acp` 子命令「Run an ACP bridge backed by the Gateway」，握手没实测。
  { id: 'openclaw', label: 'OpenClaw', command: 'openclaw', login: 'openclaw', transports: ['acp'], args: ['acp'] },
];
// 调用处多、手上没有账本，所以放一份模块里的名单；core 启动时和每次增删改后 loadAgents 重读。
let added: Agent[] = [];
/** 加进来的排在表前面：从登记处加的可能和表里同名（表里那家本机没装，用 npx 起）。 */
export const agentOf = (id: BrainId): Agent | undefined => added.find((a) => a.id === id) ?? AGENTS.find((a) => a.id === id);
export const addedAgents = (db: Database.Database): AddedAgent[] => getSetting({ db }, 'brain.agents') ?? [];
const SAFE_ARG = /^[\w./:@+=-]+$/;
const shellQuote = (s: string) => SAFE_ARG.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
export function loadAgents(db: Database.Database): void {
  added = addedAgents(db).map((a) => ({ id: a.id, label: a.label, command: a.command, args: a.args, transports: ['acp'],
    // 没登录时让主人照着敲的那条：填的命令原样；登记处下载到安装目录的二进制不在 PATH 里，留完整路径；npx/uvx 走短命令名。
    login: a.typed ?? (a.registry && isAbsolute(a.command) && basename(a.command) !== 'npx' && basename(a.command) !== 'uvx'
      ? [a.command, ...a.args].map(shellQuote).join(' ')
      : [basename(a.command), ...a.args].join(' ')),
    ...(a.env && { env: a.env }), ...(a.registry && { registry: a.registry.id }) }));
}
/** 图标经 core 转一道（见 registry.ts 的 fetchIcon）：登记处的 CDN 不给图片跨域头，看板拿它当遮罩取不到。 */
export const iconPath = (registryId: string): string => `/api/brain/icons/${registryId}`;
export const iconOf = (id: BrainId): string | undefined => {
  const registry = agentOf(id)?.registry;
  return registry ? iconPath(registry) : undefined;
};

/** 除了 PATH 再看几个常见的用户安装目录：launchd 起的 core 拿到的 PATH 很短。 */
export function agentDirs(env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME ?? '';
  const extra = home ? ['.local/bin', '.npm-global/bin', '.bun/bin', '.cargo/bin', '.openclaw/bin'].map((d) => join(home, d)) : [];
  return [...new Set([...(env.PATH ?? '').split(delimiter).filter(Boolean), ...extra, '/opt/homebrew/bin', '/usr/local/bin'])];
}
const runnable = (path: string) => { const s = statSync(path, { throwIfNoEntry: false }); return s?.isFile() === true && (s.mode & 0o111) !== 0; };
/** 一个命令在这几个目录里的绝对路径；给的就是绝对路径时只看它自己。只看文件在不在、能不能执行，不跑它。 */
export function findIn(dirs: string[], command: string): string | undefined {
  if (isAbsolute(command)) return runnable(command) ? command : undefined;
  return command.includes('/') ? undefined : dirs.map((dir) => join(dir, command)).find(runnable);
}
/** 本机装了的：id → 可执行文件的绝对路径。加进来的在后面，和表里同名时盖过表里的（agentOf 也是它优先）。 */
export function scanAgents(dirs: string[]): Map<BrainId, string> {
  const out = new Map<BrainId, string>();
  for (const a of [...AGENTS, ...added]) { const path = findIn(dirs, a.command); if (path) out.set(a.id, path); }
  return out;
}

/** 随包锁定的 codex 原生二进制路径；打包不全或不支持的平台返回 undefined。 */
export function bundledCodex(): string | undefined {
  try { return codexInstall().binary; } catch { return undefined; }
}

/** 按表造一家；path 是扫到的位置，没扫到就按命令名交给 PATH（起不来时看板显示没装）。 */
export function makeAgent(id: BrainId, base: CliBrainOptions, path?: string): BrainProvider | undefined {
  const a = agentOf(id);
  if (!a) return undefined;
  const mode = () => linkModeOf(base.db, id);
  // agent 多是 `#!/usr/bin/env node` 之类：把它所在的目录放进子进程 PATH 最前面，才找得到同目录的解释器。
  // 命令用扫到的绝对路径：launchd 起的 core PATH 很短，光凭名字找不到装在用户目录里的。
  const command = path ?? a.command;
  const env = { ...base.env, PATH: [path && dirname(path), base.env.PATH].filter(Boolean).join(delimiter) };
  const own = { ...base, env, bin: [command] };
  if (id === 'claude') return new DualBrain({ native: new ClaudeCodeBrain(own), acp: new AcpBrain({ kind: 'claude', ...own }), mode });
  // 原生 CodexBrain 与 codex-acp 对齐同一份随包锁定的 codex 二进制，避免 PATH 版本与随包版本漂移。
  if (id === 'codex') {
    const bundled = bundledCodex();
    const codexCommand = bundled ?? command;
    const codexEnv = { ...base.env, PATH: [bundled && dirname(bundled), path && dirname(path), base.env.PATH].filter(Boolean).join(delimiter) };
    // 只查原始 PATH，不能把为适配器前置的内置目录又算成本机安装。
    const local = () => findIn(agentDirs(base.env).filter(dir => !bundled || dir !== dirname(bundled)), 'codex');
    const native = new CodexBrain({ ...base, env: codexEnv, bin: [codexCommand], installation: { bundled: !!bundled, local } });
    return new DualBrain({ native, acp: new AcpBrain({ kind: 'codex', ...base, env: codexEnv }), mode });
  }
  if (id === 'pi') return new PiBrain(own);
  if (!a.args) return undefined;
  return new AcpBrain({ ...base, env, kind: { id, command, args: a.args, login: a.login, ...(a.env && { env: a.env }) } });
}
