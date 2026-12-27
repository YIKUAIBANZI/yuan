// 统一策略决策点（PDP）：单份解析与分类表，供前台 ACP、元的手 bash、工人权限回调、命令垫片共用。
// 评估顺序严格遵守 deny > ask > allow（拒绝优先）；静态解析不完备的高危写法按 fail-safe 处理。
import { basename, join, relative, resolve, sep } from 'node:path';
import type { PermissionPolicy, PolicyAction, PolicyEffect, SteerAction } from '@yuan/shared';
import { DEFAULT_PERMISSION_POLICY, POLICY_EFFECT_RANK, normalizePermissionPolicy } from '@yuan/shared';

export type PolicyDecision = {
  effect: PolicyEffect;
  /** 触发最终裁决（或最高优先级）的动作类别。 */
  action: PolicyAction;
  /** 本条命令识别出的全部动作类别（去重）。 */
  actions: PolicyAction[];
  /** 给人或日志看的简短原因。 */
  reason: string;
};

export type CommandContext = {
  cwd?: string;
  home?: string;
};

const WRAPPERS = new Set(['sudo', 'env', 'command', 'exec', 'nohup', 'time', 'builtin']);
const ENV_VALUED = new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string', '-P']);
const GIT_VALUED = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
const SHELLS = ['bash', 'sh', 'zsh', 'dash'];

const READ_ONLY_BINS = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'rg', 'grep', 'egrep', 'fgrep', 'awk', 'sed',
  'pwd', 'which', 'whereis', 'type', 'file', 'stat', 'du', 'df', 'echo', 'printf',
  'date', 'uname', 'whoami', 'id', 'ps', 'lsof', 'readlink', 'realpath', 'dirname',
  'basename', 'sort', 'uniq', 'cut', 'tr', 'jq', 'diff', 'comm', 'less', 'more', 'tree',
  'find', 'launchctl', 'sqlite3', 'test', '[', 'true', 'false', 'env', 'printenv',
]);

// 包管理器和 gh 的全局选项里会吃掉下一个词的那几个；不跳过去，`npm --prefix x publish` 就认不出子命令。垫片里同一份名单。
const SHARED_VALUED = ['--registry', '--tag', '--access', '--otp'];
const PACKAGE_VALUED = new Map([
  ['npm', new Set([...SHARED_VALUED, '--prefix', '-C', '-w', '--workspace', '--userconfig', '--cache', '--loglevel'])],
  ['pnpm', new Set([...SHARED_VALUED, '--prefix', '-C', '--dir', '-F', '--filter', '--filter-prod', '--reporter', '--loglevel'])],
  ['yarn', new Set([...SHARED_VALUED, '--cwd'])],
]);
const GH_VALUED = new Set(['-R', '--repo']);
const RUNNER_VALUED = new Set(['-p', '--package', '-c', '--call', '-w', '--workspace', '--prefix', '--cache', '--registry', '--userconfig', '--loglevel']);

const DELETE_BINS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'srm']);
const SCRIPT_BINS = new Set(['python', 'python3', 'node', 'ruby', 'perl']);
const SCRIPT_DELETE_RE = /\b(os\.unlink|os\.remove|shutil\.rmtree|Path\([^)]*\)\.unlink|fs\.rmSync|fs\.unlinkSync|fs\.rmdirSync|fs\.rm|fs\.unlink|rmSync|unlinkSync|rmdirSync|File\.delete|FileUtils\.rm_rf|unlink)\b/;

const ACTION_REASON: Record<PolicyAction, string> = {
  credentials: '碰凭据与钥匙串',
  delete: '删除或不可逆覆盖文件',
  push: '推送代码到远端',
  merge: '合并分支',
  publish: '发布包',
  deploy: '部署上线',
  external_send: '对外发帖或评论',
  privilege: '提权执行（sudo）',
  write_cmd: '执行常规写入或运行命令',
  read_cmd: '只读查询命令',
};

const FLOOR_ACTION_SET = new Set<string>(['credentials', 'push', 'merge', 'publish', 'deploy', 'external_send']);

/** 按 shell 复合分隔符切段（; && || | & 换行 ( ) `）；尊重单/双引号与引号外反斜杠转义。 */
export function splitShellSegments(command: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;
    if (quote === "'") {
      cur += c;
      if (c === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (c === '\\' && i + 1 < command.length) {
        cur += c + (command[++i] as string);
        continue;
      }
      cur += c;
      if (c === '"') quote = null;
      continue;
    }
    if (c === '\\' && i + 1 < command.length) {
      cur += c + (command[++i] as string);
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    if (';&|\n()`'.includes(c)) {
      parts.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  parts.push(cur);
  return parts;
}

/** 拆单段命令为词元；去掉外层引号和引号外前导反斜杠（如 `\rm` -> `rm`）。 */
export function tokenizeSegment(segment: string): string[] {
  const out: string[] = [];
  let cur = '';
  let active = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i] as string;
    if (quote === "'") {
      if (c === "'") quote = null;
      else cur += c;
      active = true;
      continue;
    }
    if (quote === '"') {
      if (c === '\\' && i + 1 < segment.length && '"\\$`'.includes(segment[i + 1] as string)) {
        cur += segment[++i] as string;
        active = true;
        continue;
      }
      if (c === '"') quote = null;
      else cur += c;
      active = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (active) out.push(cur);
      cur = '';
      active = false;
      continue;
    }
    if (c === '\\' && i + 1 < segment.length) {
      cur += segment[++i] as string;
      active = true;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      active = true;
      continue;
    }
    cur += c;
    active = true;
  }
  if (active) out.push(cur);
  return out;
}

/** 提取双引号内嵌套的 $(...) 与 `...` 子命令，避免 `echo "$(rm -rf foo)"` 绕过。 */
function extractEmbeddedSubshells(command: string): string[] {
  const out: string[] = [];
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;
    if (quote === "'") { if (c === "'") quote = null; continue; }
    if (c === '\\' && i + 1 < command.length) { i++; continue; }
    if (c === "'") { if (!quote) quote = "'"; continue; }
    if (c === '"') { quote = quote === '"' ? null : '"'; continue; }
    if (quote === '"') {
      if (c === '$' && command[i + 1] === '(') {
        let depth = 1; let j = i + 2;
        while (j < command.length && depth > 0) {
          if (command[j] === '\\') { j += 2; continue; }
          if (command[j] === '(') depth++;
          else if (command[j] === ')') depth--;
          j++;
        }
        if (depth === 0) out.push(command.slice(i + 2, j - 1));
        i = j - 1;
      } else if (c === '`') {
        let j = i + 1;
        while (j < command.length && command[j] !== '`') {
          if (command[j] === '\\') j += 2; else j++;
        }
        if (j < command.length) out.push(command.slice(i + 1, j));
        i = j;
      }
    }
  }
  return out;
}

/** 剥掉环境变量赋值与 sudo/env/command/nohup/exec/time 等包装器，并记录是否经过 sudo。 */
export function unwrapCommand(rawWords: string[]): { tool: string | undefined; rest: string[]; sawSudo: boolean } {
  let i = 0;
  let sawSudo = false;
  while (i < rawWords.length) {
    const w = rawWords[i] as string;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { i++; continue; }
    const base = basename(w);
    if (!WRAPPERS.has(base)) break;
    if (base === 'sudo') sawSudo = true;
    i++;
    // 跳过包装器自身选项（例如 env -u PATH、command -p、sudo -u root）
    while (i < rawWords.length) {
      const opt = rawWords[i] as string;
      if (opt === '--') { i++; break; }
      if (!opt.startsWith('-')) break;
      i++;
      if ((base === 'env' && ENV_VALUED.has(opt)) || (base === 'sudo' && ['-u', '-g', '-C', '-p', '-h'].includes(opt))) {
        i++;
      }
    }
  }
  const head = rawWords[i];
  if (!head) return { tool: undefined, rest: [], sawSudo };
  return { tool: basename(head), rest: rawWords.slice(i + 1), sawSudo };
}

function insideDir(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('/');
}

/** 判断 rm/rmdir/unlink 的所有目标参数是否全部严格落在 /tmp 或 /private/tmp 下（不含变量/通配符/tmp 根本身）。 */
function allDeleteTargetsInTmp(args: string[], ctx: CommandContext): boolean {
  const targets: string[] = [];
  let endOpts = false;
  for (const a of args) {
    if (!endOpts && a === '--') { endOpts = true; continue; }
    if (!endOpts && a.startsWith('-')) continue;
    targets.push(a);
  }
  if (targets.length === 0) return false;
  const cwd = ctx.cwd ?? '/tmp';
  const home = ctx.home;
  for (const raw of targets) {
    // 含变量或通配符/括号展开时无法静态确认不越界，按 fail-safe 视为非 /tmp。
    if (/[$*?[\]{}]/.test(raw)) return false;
    const expanded = raw === '~' && home ? home : raw.startsWith('~/') && home ? join(home, raw.slice(2)) : raw;
    const abs = resolve(cwd, expanded);
    if (!insideDir('/tmp', abs) && !insideDir('/private/tmp', abs)) return false;
  }
  return true;
}

/** 检测是否有写文件重定向（`> file` / `1> file` / `>> file`），忽略 `/dev/null` 和 `>&2`。 */
function hasFileRedirect(rawTokens: string[]): boolean {
  for (let i = 0; i < rawTokens.length; i++) {
    const t = rawTokens[i] as string;
    if (/^(?:1?>>?)(?!&)/.test(t)) {
      const target = t.replace(/^1?>>?/, '') || rawTokens[i + 1] || '';
      if (target && target !== '/dev/null' && !target.startsWith('&')) return true;
    }
  }
  return false;
}

/** 跳过选项取前两个词（子命令和它的参数）；after 是子命令之后的原样参数。 */
function subcommand(args: string[], valued: ReadonlySet<string>): { first?: string; second?: string; after: string[] } {
  const at: number[] = [];
  for (let i = 0; i < args.length && at.length < 2; i++) {
    const a = args[i] as string;
    if (valued.has(a)) i++;
    else if (!a.startsWith('-')) at.push(i);
  }
  const [i, j] = at;
  return { first: args[i ?? -1], second: args[j ?? -1], after: i === undefined ? [] : args.slice(i + 1) };
}

/** npx、dlx 一类代跑的是不是 vercel / wrangler 的部署。 */
function runsDeploy(args: string[]): boolean {
  const { first, after } = subcommand(args, RUNNER_VALUED);
  return /^(vercel|wrangler)(@.*)?$/.test(first ?? '') && after[0] === 'deploy';
}

function classifySegment(segment: string, ctx: CommandContext, allowTmpDelete: boolean): PolicyAction[] {
  const rawTokens = tokenizeSegment(segment);
  if (rawTokens.length === 0) return [];
  const hits: PolicyAction[] = [];
  const redirectWrite = hasFileRedirect(rawTokens);

  // 去掉重定向 token 以便正确识别命令与参数
  const cleanTokens: string[] = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const t = rawTokens[i] as string;
    if (/^(?:\d?>>?|&>>?|<<?)$/.test(t)) { i++; continue; }
    if (/^(?:\d?>>?|&>>?)/.test(t)) continue;
    cleanTokens.push(t);
  }
  if (cleanTokens.length === 0) return redirectWrite ? ['write_cmd'] : [];

  const { tool, rest, sawSudo } = unwrapCommand(cleanTokens);
  if (sawSudo) hits.push('privilege');
  if (!tool) return hits.length ? hits : redirectWrite ? ['write_cmd'] : [];

  // 嵌套 shell：bash/sh/zsh -c '...'
  if (SHELLS.includes(tool)) {
    const idx = rest.findIndex((a) => a === '-c' || /^-[a-z]*c[a-z]*$/.test(a));
    if (idx >= 0 && rest[idx + 1]) {
      hits.push(...classifyCommandActions(rest[idx + 1] as string, ctx, allowTmpDelete));
      return hits;
    }
  }

  // 1. 凭据
  if (tool === 'security') hits.push('credentials');

  // 2. 删除与不可逆破坏
  if (DELETE_BINS.has(tool)) {
    if (!allowTmpDelete || !allDeleteTargetsInTmp(rest, ctx)) hits.push('delete');
    else hits.push('write_cmd');
  } else if (tool === 'find') {
    const hasDelete = rest.includes('-delete');
    const execIdx = rest.findIndex((a) => a === '-exec' || a === '-execdir');
    const execBin = execIdx >= 0 ? basename(rest[execIdx + 1] ?? '') : '';
    if (hasDelete || DELETE_BINS.has(execBin)) hits.push('delete');
  } else if (tool === 'xargs') {
    let j = 0;
    while (j < rest.length && (rest[j] as string).startsWith('-')) {
      const f = rest[j] as string;
      j += ['-I', '-L', '-n', '-P', '-d', '-E', '-s'].includes(f) ? 2 : 1;
    }
    const sub = rest[j];
    if (sub && DELETE_BINS.has(basename(sub))) hits.push('delete');
  } else if (tool === 'rsync' && rest.some((a) => a === '--delete' || a.startsWith('--delete-'))) {
    hits.push('delete');
  } else if (SCRIPT_BINS.has(tool)) {
    const joined = rest.join(' ');
    if (SCRIPT_DELETE_RE.test(joined)) hits.push('delete');
  }

  // 3. Git 动作
  let gitReadOnly = false;
  if (tool === 'git') {
    let i = 0;
    for (let w = rest[0]; w?.startsWith('-'); w = rest[i]) i += GIT_VALUED.has(w) ? 2 : 1;
    const sub = rest[i];
    const subRest = rest.slice(i + 1);
    if (sub === 'push') hits.push('push');
    else if (sub === 'merge') hits.push('merge');
    else if (sub === 'clean' && subRest.some((a) => /^-[a-zA-Z]*f/.test(a) || a === '--force')) hits.push('delete');
    else if (sub === 'reset' && subRest.includes('--hard')) hits.push('delete');
    else if (sub === 'branch' && subRest.includes('-D')) hits.push('delete');
    else if (sub === 'checkout' && (subRest.includes('--') || subRest.includes('.'))) hits.push('delete');
    else if (sub && ['status', 'diff', 'log', 'show', 'grep', 'ls-files', 'rev-parse', 'remote', 'tag', 'describe', 'blame', 'shortlog', 'config'].includes(sub)) {
      if (!(sub === 'config' && subRest.some((a) => !a.startsWith('-')) && !subRest.includes('--get') && !subRest.includes('--list') && !subRest.includes('-l'))) {
        gitReadOnly = true;
      }
    } else if (sub === 'branch' && !subRest.some((a) => a === '-d' || a === '-D' || a === '-m' || a === '-M')) {
      gitReadOnly = true;
    }
  }

  // 4. 发布 / 部署 / 对外发帖
  const [sub, arg] = rest;
  const valued = PACKAGE_VALUED.get(tool);
  if (valued) {
    const { first, second, after } = subcommand(rest, valued);
    if (first === 'publish') hits.push('publish');
    if ((tool === 'npm' || tool === 'pnpm') && (first === 'deploy' || (first === 'run' && second === 'deploy'))) hits.push('deploy');
    if ((tool === 'pnpm' || tool === 'yarn') && first === 'dlx' && runsDeploy(after)) hits.push('deploy');
  }
  if (tool === 'npx' && runsDeploy(rest)) hits.push('deploy');
  if ((tool === 'vercel' || tool === 'wrangler') && sub === 'deploy') hits.push('deploy');
  let ghReadOnly = false;
  if (tool === 'gh') {
    const { first: group, second: verb } = subcommand(rest, GH_VALUED);
    if ((group === 'pr' || group === 'issue') && (verb === 'create' || verb === 'comment')) hits.push('external_send');
    else if (group === 'pr' && verb === 'merge') hits.push('merge');
    else if (group === 'release' && verb === 'create') hits.push('publish');
    else if (group === 'repo' && verb === 'create' && rest.includes('--push')) hits.push('push');
    else if ((sub === 'pr' || sub === 'issue' || sub === 'repo' || sub === 'run') && ['list', 'view', 'status', 'diff', 'checks'].includes(arg ?? '')) ghReadOnly = true;
    else if (sub === 'auth' && arg === 'status') ghReadOnly = true;
  }

  if (hits.length > 0) return hits;
  if (redirectWrite) return ['write_cmd'];

  // 5. 只读 vs 常规写入命令
  const isReadOnly = gitReadOnly || ghReadOnly || (
    READ_ONLY_BINS.has(tool)
    && !(tool === 'sed' && rest.some((a) => a === '-i' || a.startsWith('-i')))
    && !(tool === 'find' && rest.some((a) => a === '-exec' || a === '-execdir' || a === '-ok'))
    && !(tool === 'sqlite3' && !rest.includes('-readonly') && /\b(DELETE|DROP|UPDATE|INSERT|ALTER|CREATE|REPLACE|VACUUM)\b/i.test(rest.join(' ')))
    && !(tool === 'launchctl' && ['load', 'unload', 'bootstrap', 'bootout', 'kickstart', 'kill', 'remove', 'enable', 'disable'].includes(sub ?? ''))
  );
  return [isReadOnly ? 'read_cmd' : 'write_cmd'];
}

/** 识别整条 shell 命令命中的所有动作类别（含复合命令、bash -c、双引号内子命令）。 */
export function classifyCommandActions(command: string, ctx: CommandContext = {}, allowTmpDelete = true): PolicyAction[] {
  const hits: PolicyAction[] = [];
  for (const seg of splitShellSegments(command)) {
    hits.push(...classifySegment(seg, ctx, allowTmpDelete));
  }
  for (const sub of extractEmbeddedSubshells(command)) {
    hits.push(...classifyCommandActions(sub, ctx, allowTmpDelete));
  }
  return [...new Set(hits)];
}

/** 地板动作子集（credentials / push / merge / publish / deploy / external_send）。 */
export function classifyFloorActions(command: string, ctx: CommandContext = {}): SteerAction[] {
  return classifyCommandActions(command, ctx, true).filter((a) => FLOOR_ACTION_SET.has(a)) as SteerAction[];
}

// 推之前要扫这次往外送的提交，得知道推送在哪个仓库跑：跟着前面的 cd、git -C 和 gh 的 --source 走。
// cd 到变量、命令替换这类认不出来的返回 null，由调用方按扫不了处理。
export function pushDirs(command: string, cwd: string, home: string): string[] | null {
  const to = (from: string | null, p: string | undefined) =>
    from === null || p === undefined || p === '-' || p.includes('$') ? null : resolve(from, p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p);
  let dir: string | null = cwd;
  const out: string[] = [];
  for (const segment of splitShellSegments(command)) {
    const { tool, rest } = unwrapCommand(tokenizeSegment(segment));
    if (tool === 'cd') { dir = to(dir, rest[0] ?? home); continue; }
    if (tool && SHELLS.includes(tool) && rest.includes('-c')) {
      const inner = rest[rest.indexOf('-c') + 1];
      const dirs = inner === undefined || dir === null ? null : pushDirs(inner, dir, home);
      if (dirs === null) { if (inner && classifyFloorActions(inner).includes('push')) return null; continue; }
      out.push(...dirs); continue;
    }
    if (!tool || !classifyFloorActions(segment).includes('push')) continue;
    let at = dir;
    // gh repo create --push 推的是 --source 指的目录，没给就是当前目录。
    if (tool === 'gh') {
      const s = rest.findIndex((w) => w === '--source' || w === '-s' || w.startsWith('--source='));
      const source = rest[s]?.startsWith('--source=') ? rest[s]?.slice('--source='.length) : rest[s + 1];
      if (s >= 0) at = to(at, source);
    }
    for (let i = 0; tool === 'git' && rest[i]?.startsWith('-'); i += GIT_VALUED.has(rest[i] ?? '') ? 2 : 1) if (rest[i] === '-C') at = to(at, rest[i + 1]);
    if (at === null) return null;
    out.push(at);
  }
  return [...new Set(out)];
}

/** 按策略表裁决一条 shell 命令（严格遵循 deny > ask > allow）。 */
export function evaluateCommand(command: string, rawPolicy?: PermissionPolicy | null, ctx: CommandContext = {}): PolicyDecision {
  const policy = normalizePermissionPolicy(rawPolicy ?? DEFAULT_PERMISSION_POLICY);
  const actions = classifyCommandActions(command, ctx, policy.allow_tmp_delete);
  if (actions.length === 0) {
    return { effect: policy.rules.read_cmd, action: 'read_cmd', actions: ['read_cmd'], reason: ACTION_REASON.read_cmd };
  }
  let topEffect: PolicyEffect = 'allow';
  let topAction: PolicyAction = actions[0] as PolicyAction;
  for (const a of actions) {
    const eff = policy.rules[a];
    if (POLICY_EFFECT_RANK[eff] > POLICY_EFFECT_RANK[topEffect]) {
      topEffect = eff;
      topAction = a;
    }
  }
  return { effect: topEffect, action: topAction, actions, reason: ACTION_REASON[topAction] };
}

export type ToolCallInput = {
  /** 工具名（Claude SDK 工具名如 Bash/Read/Edit，或 ACP title 如 yuan_bash）。 */
  name?: string;
  /** ACP toolCall.kind（read/search/think/edit/delete/execute/fetch/other）。 */
  kind?: string;
  /** 工具输入对象（兼容 rawInput.command 与 Antigravity 的 rawInput.CommandLine）。 */
  rawInput?: Record<string, unknown>;
  /** 顶层或 toolCall._meta（用于识别 yuan 自己的 MCP 工具）。 */
  meta?: Record<string, unknown>;
  /** 顶层 request._meta（如 codex-acp 的 is_mcp_tool_approval）。 */
  requestMeta?: Record<string, unknown>;
  cwd?: string;
  home?: string;
};

/** 从任意提供方（Claude / Codex / Antigravity / 通用 ACP）的 rawInput 里提取 shell 命令。 */
export function extractCommand(rawInput?: Record<string, unknown>): string | undefined {
  if (!rawInput) return undefined;
  if (typeof rawInput.command === 'string' && rawInput.command.trim()) return rawInput.command;
  if (typeof rawInput.CommandLine === 'string' && rawInput.CommandLine.trim()) return rawInput.CommandLine;
  if (typeof rawInput.command_line === 'string' && rawInput.command_line.trim()) return rawInput.command_line;
  return undefined;
}

/** 从任意提供方的 rawInput 里提取工作目录。 */
export function extractCwd(rawInput?: Record<string, unknown>): string | undefined {
  if (!rawInput) return undefined;
  if (typeof rawInput.cwd === 'string' && rawInput.cwd.trim()) return rawInput.cwd;
  if (typeof rawInput.Cwd === 'string' && rawInput.Cwd.trim()) return rawInput.Cwd;
  if (typeof rawInput.working_dir === 'string' && rawInput.working_dir.trim()) return rawInput.working_dir;
  return undefined;
}

/** 判断这次 ACP 权限请求是不是在调元自己的 MCP 工具（元的工具自己在执行点拦截，无需 ACP 外层再弹一次卡）。 */
export function isYuanMcpToolCall(input: ToolCallInput): boolean {
  if (input.requestMeta?.is_mcp_tool_approval === true) return true;
  if (typeof input.name === 'string' && input.name.startsWith('mcp__yuan__')) return true;
  const mcp = input.meta?.mcp as { server?: unknown } | undefined;
  if (mcp?.server === 'yuan') return true;
  if (input.meta?.is_mcp_tool_call === true && typeof input.name === 'string' && input.name.startsWith('yuan_')) return true;
  // Antigravity 1.6 起不带 _meta，MCP 工具都叫 call_mcp_tool，服务名在输入里。
  if (input.name === 'call_mcp_tool' && input.rawInput?.ServerName === 'yuan') return true;
  return false;
}

/** 统一裁决一次结构化工具调用（供 ACP 大脑与开放档工人共用）。 */
export function evaluateToolCall(input: ToolCallInput, rawPolicy?: PermissionPolicy | null): PolicyDecision {
  if (isYuanMcpToolCall(input)) {
    return { effect: 'allow', action: 'read_cmd', actions: ['read_cmd'], reason: '元内置 MCP 工具（由执行点自行拦截）' };
  }
  const policy = normalizePermissionPolicy(rawPolicy ?? DEFAULT_PERMISSION_POLICY);
  const cmd = extractCommand(input.rawInput);
  if (cmd !== undefined) {
    return evaluateCommand(cmd, policy, { cwd: extractCwd(input.rawInput) ?? input.cwd, home: input.home });
  }
  const kind = input.kind?.toLowerCase();
  const name = input.name ?? '';
  if (kind === 'delete') {
    return { effect: policy.rules.delete, action: 'delete', actions: ['delete'], reason: ACTION_REASON.delete };
  }
  if (kind === 'read' || kind === 'search' || kind === 'think' || kind === 'fetch'
    || ['Read', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'TodoWrite', 'Skill', 'Task', 'Agent'].includes(name)) {
    return { effect: policy.rules.read_cmd, action: 'read_cmd', actions: ['read_cmd'], reason: ACTION_REASON.read_cmd };
  }
  if (kind === 'edit' || kind === 'move' || ['Edit', 'Write', 'NotebookEdit'].includes(name)) {
    return { effect: policy.rules.write_cmd, action: 'write_cmd', actions: ['write_cmd'], reason: ACTION_REASON.write_cmd };
  }
  // 未知工具：按 write_cmd 或 fail-safe ask（在 balanced 下避免静默放行未知危险工具）
  return { effect: 'ask', action: 'write_cmd', actions: ['write_cmd'], reason: '未知工具调用' };
}

/** 算出可放行给 floor.sh 垫片的额外允许类别（例如用户在极速档把 merge 设为 allow 时，垫片不再矛盾拦截）。 */
export function policyFloorAllowList(rawPolicy?: PermissionPolicy | null): SteerAction[] {
  const policy = normalizePermissionPolicy(rawPolicy ?? DEFAULT_PERMISSION_POLICY);
  const allowed: SteerAction[] = [];
  for (const action of ['merge', 'publish', 'deploy', 'external_send'] as const) {
    if (policy.rules[action] === 'allow') allowed.push(action);
  }
  return allowed;
}
