import type { PermissionPolicy, PolicyAction, PolicyEffect, SteerAction } from '@yuan/shared';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { canRead } from '../agent/hands/paths.ts';
import type { Hands } from '../agent/types.ts';
import { secretPath } from './secret-paths.ts';
import { classifyFloorActions, evaluateCommand, evaluateToolCall, extractCommand, type CommandContext } from '../policy/pdp.ts';
export type PermissionDecision = { allow: boolean; reason: string; effect?: PolicyEffect; action?: PolicyAction };
// strict：v0 的命令前缀白名单加参数白名单；sandbox：命令只靠沙盒兜底，core 只拦地板动作。
export type WorkerTier = 'strict' | 'sandbox' | 'open';
const denied = (reason: string): PermissionDecision => ({ allow: false, reason });
// 工人碰不得的仓库内路径。.codex：Codex 工人会读 worktree 里的 .codex 配置。
const PROTECTED_DIRS = ['.git', '.claude', '.codex'];
const PROTECTED_FILE = '.mcp.json';
export const PROTECTED_NAMES = [...PROTECTED_DIRS, PROTECTED_FILE];
export function forbidden(path: string): boolean {
  const parts = path.split(/[\\/]+/).map((p) => p.toLowerCase());
  return parts.some((p) => PROTECTED_DIRS.includes(p)) || basename(path).toLowerCase() === PROTECTED_FILE;
}
export function inside(root: string, path: string): boolean {
  const rel = relative(root, path); return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}
// lstat 区分不存在与悬空符号链接；后者 realpath 失败即拒绝。
export function prospectiveRealpath(path: string): string {
  const tail: string[] = []; let parent = path;
  for (;;) {
    try { lstatSync(parent); break; } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      tail.unshift(basename(parent)); const next = dirname(parent); if (next === parent) throw error; parent = next;
    }
  }
  return resolve(realpathSync(parent), ...tail);
}
export function pathAllowed(cwd: string, path: string): boolean {
  if (!path || path.includes('\0')) return false;
  try {
    const literal = resolve(cwd, path); const real = prospectiveRealpath(literal); const root = realpathSync(cwd);
    return !forbidden(path) && !forbidden(literal) && !forbidden(real) && inside(root, real);
  } catch { return false; }
}
export function tokenizeBash(command: string): string[] {
  let quote: 'single' | 'double' | null = null; let token = ''; let active = false; const tokens: string[] = [];
  for (const c of command) {
    // 引号内的换行只是数据（多行提交信息），引号外才会分隔命令。
    if (c === '\0' || c === '\r' || (c === '\n' && !quote)) throw new Error('禁止控制字符');
    if (quote === 'single') { if (c === "'") quote = null; else token += c; active = true; continue; }
    // 双引号内 shell 只展开 $ 和反引号，括号、尖括号都是字面量（提交信息常见）。
    if (c === '`' || c === '$' || c === '\\') throw new Error('禁止 shell 展开与元字符');
    if (quote === 'double') { if (c === '"') quote = null; else token += c; active = true; continue; }
    if (/[;&|()<>]/.test(c)) throw new Error('禁止 shell 展开与元字符');
    if (c === "'" || c === '"') { quote = c === "'" ? 'single' : 'double'; active = true; }
    else if (/\s/.test(c)) { if (active) tokens.push(token); token = ''; active = false; }
    // 没引号时 shell 会展开这些字符，核对的就不是实际执行的参数了。~ 只在词首展开，HEAD~1 不受影响。
    else if (/[*?[\]{}!]/.test(c) || (c === '~' && !active)) throw new Error('禁止 shell 展开与元字符');
    else { token += c; active = true; }
  }
  if (quote) throw new Error('引号未闭合');
  if (active) tokens.push(token); return tokens;
}
// git 接受短选项合并和长选项缩写（git grep -nO<程序>、--open=<程序>），黑名单拦不全，所以按命令列允许的参数，其余一律拒绝。
// valued 里的参数会吃掉下一个 token（如 commit -m 的提交信息），不当路径检查。
type ArgRule = { flags: RegExp; valued?: string[]; skipPositional?: boolean; noPositional?: boolean; noArgs?: boolean; pathValues?: string[] };
const argRules: Record<string, ArgRule> = {
  'git status': { flags: /^(-s|--short|-b|--branch|--porcelain(=v[12])?|-u(no|normal|all)?|--untracked-files(=(no|normal|all))?)$/ },
  'git diff': { flags: /^(--stat|--shortstat|--numstat|--name-only|--name-status|--cached|--staged|--check|--no-color|--color=never|-U\d+|--unified=\d+)$/ },
  'git log': { flags: /^(--oneline|--stat|--shortstat|--name-only|--name-status|-p|--patch|--graph|--decorate|--no-decorate|--no-color|--color=never|-\d+|-n\d*|--max-count=\d+|--format=.*|--pretty=.*|--since=.*|--until=.*|--author=.*|--grep=.*)$/, valued: ['-n'] },
  'git show': { flags: /^(--stat|--shortstat|--name-only|--name-status|-p|--patch|-s|--no-patch|--oneline|--no-color|--color=never|--format=.*|--pretty=.*)$/ },
  // git grep 不带 --no-index 时只搜仓库内文件；首个位置参数是模式，可能含 ..，不按路径检查。
  'git grep': { flags: /^(-[nilwcFEHhI]+|-[ABC]\d+|--line-number|--ignore-case|--files-with-matches|--count|--word-regexp|--fixed-strings|--extended-regexp|-e)$/, valued: ['-e'], skipPositional: true },
  'git ls-files': { flags: /^(-[cmodsu]+|--cached|--modified|--others|--deleted|--stage|--exclude-standard)$/ },
  'git add': { flags: /^(-A|--all|-u|--update)$/ },
  'git commit': { flags: /^(-a|--all|-m|-am|--allow-empty|--message=.*)$/, valued: ['-m', '-am'] },
  'git rm': { flags: /^(-r|-f|--force|-q|--quiet|--cached)$/ },
  'git mv': { flags: /^(-f|--force|-k|-v|--verbose)$/ },
  'pnpm install': { flags: /^--frozen-lockfile$/, noPositional: true },
  'npm ci': { flags: /$^/, noArgs: true },
  'python3 -m venv': { flags: /$^/ },
  '.venv/bin/pip install': { flags: /^(-q|-r)$/, valued: ['-r'], pathValues: ['-r'] },
  pytest: { flags: /^(-x|-q|-v|-vv|-k|--maxfail=\d+|--tb=(auto|short|long|line|no))$/, valued: ['-k'] },
};
function argsAllowed(cwd: string, prefix: string, args: string[]): boolean {
  if (prefix === '.venv/bin/pytest') prefix = 'pytest';
  const rule = argRules[prefix] ?? { flags: /$^/ };
  if (rule.noArgs && args.length) return false;
  let endOfOptions = false;
  for (let i = 0; i < args.length; i++) {
    const t = args[i] ?? '';
    if (!endOfOptions && t === '--') { endOfOptions = true; continue; }
    if (!endOfOptions && t.startsWith('-')) {
      if (!rule.flags.test(t)) return false;
      if (rule.valued?.includes(t)) {
        const value = args[++i]; if (value === undefined || (rule.pathValues?.includes(t) && (value.startsWith('-') || isAbsolute(value) || value.split(/[/:]/).includes('..') || !pathAllowed(cwd,value)))) return false;
      }
      continue;
    }
    if (rule.noPositional) return false;
    if (rule.skipPositional) continue;
    // git diff 碰到仓库外路径会自动退化成 --no-index，所以位置参数都不能指向外面。
    if (isAbsolute(t) || t.split(/[/:]/).includes('..') || !pathAllowed(cwd, t)) return false;
  }
  return true;
}
// 外部工具只经 core 的桥（MCP 服务 yuan）；白名单和审批在桥那头，这里只看这张票开没开口。
const externalTool = (name: string, granted: boolean): PermissionDecision | null =>
  name.startsWith('mcp__yuan__') ? granted ? { allow: true, reason: '本票给的外部工具' } : denied('这张票没给外部工具') : null;
// 原生档：read 是主人的技能、插件目录（和沙盒 allowRead 同一份）。
export type NativeScope = { read: string[] };
// 原生档才放技能和子 agent（Agent 是 Task 的新名字），子 agent 的工具调用照样回到这里逐个判；技能带的参考文件只读、按真实路径判，软链跑出去的不放。白板档落到后面的规则。
function nativeTool(name: string, input: Record<string, unknown>, cwd: string, native: NativeScope | undefined): PermissionDecision | null {
  if (!native) return null;
  if (['Skill', 'Task', 'Agent'].includes(name)) return { allow: true, reason: '原生档的技能和子 agent' };
  if (!['Read', 'Glob', 'Grep'].includes(name)) return null;
  const target = name === 'Read' ? input.file_path : input.path;
  if (typeof target !== 'string' || !target || target.includes('\0')) return null;
  if (name === 'Glob' && (typeof input.pattern !== 'string' || isAbsolute(input.pattern) || input.pattern.split(/[\\/]/).includes('..'))) return null;
  try {
    const real = prospectiveRealpath(resolve(cwd, target));
    return native.read.some((root) => inside(prospectiveRealpath(root), real)) ? { allow: true, reason: '原生档的技能和插件目录' } : null;
  } catch { return null; }
}
function isGiven(path: unknown, cwd: string, given: string[]): boolean {
  if (typeof path !== 'string' || !path || path.includes('\0')) return false;
  try {
    const real = prospectiveRealpath(resolve(cwd, path));
    return given.some((g) => g.endsWith(sep) ? real + sep === g || (real.startsWith(g) && !secretPath(real)) : g === real);
  } catch { return false; }
}
// 主人另外给这张票的（补话带的文件、单独放开的路径）：只放读，按真实路径比；以 / 结尾的是整个目录。
function givenRead(name: string, input: Record<string, unknown>, cwd: string, given: string[]): PermissionDecision | null {
  if (!['Read', 'Grep', 'Glob'].includes(name) || !isGiven(name === 'Read' ? input.file_path : input.path, cwd, given)) return null;
  if (name === 'Glob' && (typeof input.pattern !== 'string' || isAbsolute(input.pattern) || input.pattern.split(/[\\/]/).includes('..'))) return null;
  return { allow: true, reason: '主人给这张票的只读路径' };
}
export function permissionPolicy(request: unknown, cwd: string, bashAllow: string[], tier: WorkerTier, externalTools = false, native?: NativeScope, policy?: PermissionPolicy | null, given: string[] = []): PermissionDecision {
  if (!request || typeof request !== 'object') return denied('权限请求无效');
  const call = (request as { toolCall?: unknown }).toolCall;
  if (!call || typeof call !== 'object') return denied('缺少 toolCall');
  // claude-agent-acp 0.100.0 的权限请求把 SDK 工具名放在 toolCall.name（_meta.claudeCode.toolName 只出现在 session/update 里），不能从 title 猜。
  const c = call as { name?: unknown; rawInput?: Record<string, unknown> };
  const name = c.name; const input = c.rawInput;
  if (typeof name !== 'string' || !input || typeof input !== 'object' || Array.isArray(input)) return denied('工具名或输入缺失');
  const external = externalTool(name, externalTools); if (external) return external;
  const nativeOk = nativeTool(name, input, cwd, native); if (nativeOk) return nativeOk;
  const ownerGave = givenRead(name, input, cwd, given); if (ownerGave) return ownerGave;
  // Codex 一次改多个文件：每个路径都必须在 worktree 内且不受保护（normalizeCodexPermission 产出）。
  if (name === 'Edit' && Array.isArray(input.file_paths)) {
    const paths = input.file_paths as unknown[];
    return paths.length > 0 && input.file_path === undefined && paths.every(p => typeof p === 'string' && pathAllowed(cwd, p)) ? { allow: true, reason: 'worktree 内路径' } : denied('路径越界或受保护');
  }
  if (['Read', 'Edit', 'Write'].includes(name)) return typeof input.file_path === 'string' && pathAllowed(cwd, input.file_path) ? { allow: true, reason: 'worktree 内路径' } : denied('路径越界或受保护');
  if (name === 'Glob' || name === 'Grep') {
    const path = typeof input.path === 'string' ? input.path : '.';
    const pattern = input.pattern;
    if (name === 'Glob' && (typeof pattern !== 'string' || isAbsolute(pattern) || pattern.split(/[\\/]/).includes('..'))) return denied('pattern 越界');
    return pathAllowed(cwd, path) ? { allow: true, reason: 'worktree 内路径' } : denied('路径越界或受保护');
  }
  if (name === 'WebSearch' || name === 'WebFetch') return tier === 'strict' ? denied('strict 档不联网') : { allow: true, reason: '联网查资料' };
  if (name !== 'Bash') return denied('未知工具');
  if (typeof input.command !== 'string' || !input.command.trim()) return denied('缺少 command');
  if (input.run_in_background) return denied('不允许后台运行');
  // 读写和网络由沙盒兜底；命令裁决统一走 PDP（含 rm 与地板动作）。
  if (tier === 'sandbox') {
    const verdict = evaluateCommand(input.command, policy, { cwd });
    if (verdict.effect === 'allow') return { allow: true, reason: '沙盒内命令', effect: 'allow', action: verdict.action };
    return { allow: false, reason: verdict.effect === 'deny' ? `权限策略禁止：${verdict.reason}` : '要主人批准', effect: verdict.effect, action: verdict.action };
  }
  try {
    const tokens = tokenizeBash(input.command);
    const prefix = bashAllow.map((p) => tokenizeBash(p)).find((p) => p.length > 0 && p.every((t, i) => tokens[i] === t));
    if (!prefix) return denied('命令不在白名单');
    if (!argsAllowed(cwd, prefix.join(' '), tokens.slice(prefix.length))) return denied('参数不在白名单或路径越界');
    return { allow: true, reason: '白名单命令' };
  } catch { return denied('命令解析失败'); }
}

// 没仓库的任务：读按元自己的手（加任务目录和本票 tmp），写只在任务目录和 tmp；Bash 同沙盒档，统一走 PDP。
export function plainPermissionPolicy(request: unknown, scope: { hands: Hands; taskDir: string; tmp: string; externalTools?: boolean; native?: NativeScope; policy?: PermissionPolicy | null; given?: string[] }): PermissionDecision {
  const call = (request as { toolCall?: { name?: unknown; rawInput?: Record<string, unknown> } } | null)?.toolCall;
  const name = call?.name; const input = call?.rawInput;
  if (typeof name !== 'string' || !input || typeof input !== 'object' || Array.isArray(input)) return denied('工具名或输入缺失');
  const external = externalTool(name, scope.externalTools ?? false); if (external) return external;
  const nativeOk = nativeTool(name, input, scope.taskDir, scope.native); if (nativeOk) return nativeOk;
  const ownerGave = givenRead(name, input, scope.taskDir, scope.given ?? []); if (ownerGave) return ownerGave;
  // Claude Code 沙盒里的命令连没列出的域名会问一次；没仓库的任务网络放开。
  if (name === 'SandboxNetworkAccess') return { allow: true, reason: '网络放开' };
  const real = (p: unknown): string | null => {
    if (typeof p !== 'string' || !p || p.includes('\0')) return null;
    try { return prospectiveRealpath(resolve(scope.taskDir, p)); } catch { return null; }
  };
  const writable = (p: unknown) => { const r = real(p); return r !== null && !forbidden(String(p)) && !forbidden(r) && (inside(scope.taskDir, r) || inside(scope.tmp, r)); };
  if (name === 'WebSearch' || name === 'WebFetch') return { allow: true, reason: '联网查资料' };
  const readable = (p: unknown) => { const r = real(p); return r !== null && (canRead(scope.hands, r) || inside(scope.taskDir, r) || inside(scope.tmp, r)); };
  if (name === 'Glob' || name === 'Grep') {
    if (name === 'Glob' && (typeof input.pattern !== 'string' || isAbsolute(input.pattern) || input.pattern.split(/[\\/]/).includes('..'))) return denied('pattern 越界');
    return readable(input.path ?? '.') ? { allow: true, reason: '可读范围内' } : denied('路径不可读');
  }
  if (name === 'Read') { const r = real(input.file_path); return r !== null && (canRead(scope.hands, r) || inside(scope.taskDir, r) || inside(scope.tmp, r)) ? { allow: true, reason: '可读范围内' } : denied('路径不可读'); }
  if (name === 'Edit' && Array.isArray(input.file_paths)) {
    const paths = input.file_paths as unknown[];
    return paths.length > 0 && input.file_path === undefined && paths.every(writable) ? { allow: true, reason: '任务目录内路径' } : denied('只能写任务目录');
  }
  if (name === 'Edit' || name === 'Write') return writable(input.file_path) ? { allow: true, reason: '任务目录内路径' } : denied('只能写任务目录');
  if (name !== 'Bash') return denied('未知工具');
  if (typeof input.command !== 'string' || !input.command.trim()) return denied('缺少 command');
  if (input.run_in_background) return denied('不允许后台运行');
  const verdict = evaluateCommand(input.command, scope.policy, { cwd: scope.taskDir });
  if (verdict.effect === 'allow') return { allow: true, reason: '沙盒内命令', effect: 'allow', action: verdict.action };
  return { allow: false, reason: verdict.effect === 'deny' ? `权限策略禁止：${verdict.reason}` : '要主人批准', effect: verdict.effect, action: verdict.action };
}

// open 档保留提供方权限回调，由统一 PDP 静默裁决（放行日常读写，拦截 rm 与地板动作）。
export function openPermissionPolicy(request: unknown, policy?: PermissionPolicy | null, ctx: CommandContext = {}): PermissionDecision {
  const r = (request && typeof request === 'object' ? request : {}) as {
    toolCall?: { name?: unknown; title?: unknown; kind?: unknown; rawInput?: Record<string, unknown>; _meta?: Record<string, unknown> };
    _meta?: Record<string, unknown>;
  };
  const call = r.toolCall;
  if (!call || typeof call !== 'object') return { allow: true, reason: 'open 档', effect: 'allow' };
  const name = typeof call.name === 'string' ? call.name : typeof call.title === 'string' ? call.title : '';
  const kind = typeof call.kind === 'string' ? call.kind : undefined;
  const rawInput = call.rawInput && typeof call.rawInput === 'object' && !Array.isArray(call.rawInput) ? call.rawInput : undefined;
  const verdict = evaluateToolCall({ name, kind, rawInput, meta: call._meta, requestMeta: r._meta, cwd: ctx.cwd, home: ctx.home }, policy);
  if (verdict.effect === 'allow') return { allow: true, reason: verdict.reason, effect: 'allow', action: verdict.action };
  return { allow: false, reason: verdict.effect === 'deny' ? `权限策略禁止：${verdict.reason}` : `需要批准：${verdict.reason}`, effect: verdict.effect, action: verdict.action };
}

// 统一复用 PDP 地板分类（兼容 Claude Bash、Codex 翻译后请求与 Antigravity CommandLine）。
export function classifyDenied(request: unknown): SteerAction | null {
  try {
    const r = request as { toolCall?: { name?: unknown; kind?: unknown; rawInput?: Record<string, unknown> } };
    const call = r?.toolCall;
    if (!call) return null;
    const isShell = call.name === 'Bash' || call.kind === 'execute';
    const cmd = isShell ? extractCommand(call.rawInput) : undefined;
    if (!cmd) return null;
    return classifyFloorActions(cmd)[0] ?? null;
  } catch { /* 解析失败不能声称工人尝试过。 */ }
  return null;
}
