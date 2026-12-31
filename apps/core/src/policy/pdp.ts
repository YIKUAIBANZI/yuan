// 统一策略决策点（PDP）：单份解析与分类表，供前台 ACP、元的手 bash、工人权限回调、命令垫片共用。
// 评估顺序严格遵守 deny > ask > allow（拒绝优先）；静态解析不完备的高危写法按 fail-safe 处理。
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, posix, resolve, sep } from 'node:path';
import type { PermissionPolicy, PolicyAction, PolicyEffect, SteerAction } from '@yuan/shared';
import { DEFAULT_PERMISSION_POLICY, POLICY_EFFECT_RANK, normalizePermissionPolicy } from '@yuan/shared';
import { platform } from '../platform/index.ts';
import { expandHome, shellPath, within } from '../platform/paths.ts';
import { copiesKeys, eatsNext, innerCommand, normalizeRemote } from './remote-command.ts';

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
  /** 这条命令里 cd 过的地方加上 cwd，删的时候可能在其中任何一处；null 是说不准在哪。 */
  dirs?: (string | null)[];
  /** 命令在别的电脑上跑，或是 PowerShell、cmd 的写法。 */
  remote?: true;
};

// 后面跟着真正要跑的命令的词。short 是会吃掉下一个词的短选项，skip 是命令前面还有几个位置参数。
const WRAPPERS = new Map<string, { short?: string; skip?: number }>([
  ...['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', 'command', 'nohup', 'builtin', 'setsid'].map((w): [string, object] => [w, {}]),
  ['function', { skip: 1 }], ['timeout', { short: 'ks', skip: 1 }], ['gtimeout', { short: 'ks', skip: 1 }],
  ['sudo', { short: 'CDghpRrTtUu' }], ['env', { short: 'uCP' }], ['exec', { short: 'a' }], ['time', { short: 'of' }], ['nice', { short: 'n' }],
  ['caffeinate', { short: 'tw' }], ['stdbuf', { short: 'ioe' }], ['sshpass', { short: 'fdpP' }], ['xargs', { short: 'adEIJLnPRSs' }],
]);
const WRAPPER_LONG_VALUED = new Set([
  '--unset', '--chdir', '--signal', '--kill-after', '--adjustment', '--user', '--group', '--prompt', '--host', '--role', '--type', '--other-user', '--chroot',
  '--close-from', '--command-timeout', '--max-args', '--max-procs', '--max-chars', '--delimiter', '--arg-file', '--input', '--output', '--error',
]);
const GIT_VALUED = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source', '--shallow-file']);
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

// 读写系统密钥的命令：Mac 的钥匙串，Windows 的凭据管理器。
const VAULT_BINS = new Set(['security', 'cmdkey', 'vaultcmd']);
const DELETE_BINS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'srm']);
// 只在命令可能是 PowerShell 跑的时候算：Mac 上的 ri 是 Ruby 的文档命令。
const WINDOWS_DELETE_BINS = new Set(['remove-item', 'ri', 'del', 'erase', 'rd']);
const SCRIPT_BINS = new Set(['python', 'python3', 'node', 'ruby', 'perl']);
const SCRIPT_DELETE_RE = /\b(os\.unlink|os\.remove|shutil\.rmtree|Path\([^)]*\)\.unlink|fs\.rmSync|fs\.unlinkSync|fs\.rmdirSync|fs\.rm|fs\.unlink|rmSync|unlinkSync|rmdirSync|File\.delete|FileUtils\.rm_rf|unlink)\b/;

const ACTION_REASON: Record<PolicyAction, string> = {
  credentials: `碰凭据与${platform.info.vault}`,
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

/** 从 i 起外层不会切开的那一块（转义的字符、一对引号、${ }）到哪里为止；不是这类开头就返回 i。块里的 $( ) 自成一层，里面的引号不和外面配对。 */
function spanEnd(s: string, i: number): number {
  const c = s[i];
  if (c === '\\') return Math.min(i + 2, s.length);
  if (c === "'") return (s.indexOf("'", i + 1) + 1) || s.length;
  const open = c === '"' ? c : c === '$' && (s[i + 1] === "'" || s[i + 1] === '{') ? s[i + 1] : undefined;
  if (!open) return i;
  for (let j = i + (open === c ? 1 : 2); j < s.length;) {
    if (s[j] === (open === '{' ? '}' : open)) return j + 1;
    if (s[j] === '\\') j += 2;
    else if (open !== "'" && s.startsWith('$(', j)) j = walkShell(s, j + 2, true).end + 1;
    else j = open === '{' ? Math.max(spanEnd(s, j), j + 1) : j + 1;
  }
  return s.length;
}

const HEREDOC = /<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|<>()'"`]+))/y;
// 重定向里的 & 和 | 不是分隔符。
const REDIRECT_JOINED = /&>|[<>]&|>\|/y;

/** 从 start 起切段；nested 时停在和 $( 配对的那个右括号，end 是它的位置。 */
function walkShell(s: string, start: number, nested: boolean): { parts: string[]; end: number } {
  const parts: string[] = [];
  let cur = '';
  let depth = 0;
  let inTick = false;
  // 正写在一个词中间：这时的 # 只是字，$(…)# 也是；续行不算断开也不算开头。
  let inWord = false;
  let heredocs: { tabs: boolean; expands: boolean; word: string }[] = [];
  let i = start;
  while (i < s.length) {
    const span = spanEnd(s, i);
    if (span > i) { inWord ||= !s.startsWith('\\\n', i); cur += s.slice(i, span); i = span; continue; }
    const c = s[i] as string;
    // 注释里的撇号不是引号，不跳过会把后面几行都当成引号里的字。
    if (c === '#' && !inWord) {
      while (i < s.length && s[i] !== '\n' && !(inTick && s[i] === '`')) i++;
      continue;
    }
    inWord = !/[\s;&|(<>]/.test(c) && (c !== '`' || inTick);
    if (s.startsWith('<<<', i)) { cur += '<<<'; i += 3; continue; }
    HEREDOC.lastIndex = i;
    const doc = HEREDOC.exec(s);
    if (doc) {
      heredocs.push({ tabs: doc[1] === '-', expands: doc[4] !== undefined && !doc[0].includes('\\'), word: doc[2] ?? doc[3] ?? doc[4] ?? '' });
      cur += doc[0]; i += doc[0].length; continue;
    }
    REDIRECT_JOINED.lastIndex = i;
    if (REDIRECT_JOINED.test(s)) { cur += s.slice(i, i + 2); i += 2; continue; }
    i++;
    if (!';&|\n()`'.includes(c)) { cur += c; continue; }
    parts.push(cur);
    cur = '';
    if (c === '`') inTick = !inTick;
    if (nested && c === '(') depth++;
    if (nested && c === ')' && depth-- === 0) return { parts, end: i - 1 };
    if (c !== '\n') continue;
    // heredoc 的正文单独切：里面的撇号不和后面的命令配对。正文可能是送给 shell 跑的，所以照样判。
    for (const { tabs, expands, word } of heredocs) {
      const from = i;
      let to = s.length;
      for (let at = i; ;) {
        const nl = s.indexOf('\n', at);
        const line = s.slice(at, nl < 0 ? s.length : nl);
        const text = tabs ? line.replace(/^\t+/, '') : line;
        if (text === word || (nested && text.startsWith(`${word})`))) { to = at; i = at + line.length - text.length + word.length; break; }
        if (nl < 0) { i = s.length; break; }
        at = nl + 1;
      }
      const body = s.slice(from, to);
      // 结束词没加引号时，正文里的 # 和撇号只是字，后面的 $( ) 照样会跑；下面按命令切的看不见，另外摘出来。
      if (expands) parts.push(...extractEmbeddedSubshells(body, true).map((sub) => `true "$(${sub})"`));
      parts.push(...walkShell(body, 0, false).parts);
    }
    heredocs = [];
  }
  parts.push(cur);
  return { parts, end: s.length };
}

/** 按 shell 复合分隔符切段（; && || | & 换行 ( ) `）；引号、转义里的不切，注释不要，heredoc 正文单独切。 */
export function splitShellSegments(command: string): string[] {
  return walkShell(command, 0, false).parts;
}

/** spanEnd 圈出来的一块去掉引号和转义后是什么字；${ } 原样留着。 */
function unquote(block: string): string {
  if (block[0] === '\\') return block.slice(1) || block;
  if (block[0] === "'") return block.replace(/^'|'$/g, '');
  if (block.startsWith("$'")) return block.replace(/^\$'|'$/g, '').replace(/\\([^])/g, (_, c: string) => ({ n: '\n', t: '\t', r: '\r' })[c] ?? c);
  if (block[0] !== '"') return block;
  let out = '';
  for (let i = 1; i < block.length && block[i] !== '"';) {
    let to = i + 1;
    if (block[i] === '\\') {
      to++;
      if (block[i + 1] === '\n') i += 2;
      else if ('"\\$`'.includes(block[i + 1] ?? ' ')) i++;
    } else if (block.startsWith('$(', i)) to = walkShell(block, i + 2, true).end + 1;
    out += block.slice(i, to);
    i = to;
  }
  return out;
}

/** 拆单段命令为词元；去掉外层引号和引号外前导反斜杠（如 `\rm` -> `rm`）。 */
export function tokenizeSegment(segment: string): string[] {
  const out: string[] = [];
  let cur: string | undefined;
  for (let i = 0; i < segment.length;) {
    // 行尾的反斜杠是续行，连同换行一起不算字；$"…" 就是 "…"。
    if (segment.startsWith('\\\n', i)) { i += 2; continue; }
    if (segment.startsWith('$"', i)) { i++; continue; }
    const to = Math.max(spanEnd(segment, i), i + 1);
    const block = segment.slice(i, to);
    i = to;
    if (!/^\s$/.test(block)) { cur = (cur ?? '') + unquote(block); continue; }
    if (cur !== undefined) out.push(cur);
    cur = undefined;
  }
  if (cur !== undefined) out.push(cur);
  return out;
}

/** 提取双引号和 ${ } 里嵌套的 $(...) 与 `...` 子命令，避免 `echo "$(rm -rf foo)"` 绕过；引号外的切段时已经切开了。heredoc 的正文整段都像在双引号里，引号本身只是字。 */
function extractEmbeddedSubshells(segment: string, heredoc = false): string[] {
  const out: string[] = [];
  let quoted = heredoc;
  for (let i = 0; i < segment.length;) {
    if (segment.startsWith('$(', i)) {
      const { end } = walkShell(segment, i + 2, true);
      out.push(segment.slice(i + 2, end));
      i = end + 1;
    } else if (segment[i] === '`') {
      let j = i + 1;
      while (j < segment.length && segment[j] !== '`') j += segment[j] === '\\' ? 2 : 1;
      out.push(segment.slice(i + 1, j));
      i = j + 1;
    } else if (segment[i] === '"' && !heredoc) {
      quoted = !quoted;
      i++;
    } else if (segment[i] === '\\') i += 2;
    else i = quoted || segment.startsWith('${', i) ? i + 1 : Math.max(spanEnd(segment, i), i + 1);
  }
  return out;
}

// 前面单独成词的数字是文件描述符，一起摘掉。
const REDIRECT = /(?:(?<!\S)\d+)?(?:&>>?|<<<|<<-?|<>|<&|<|>>|>&|>\||>)\s*/y;

/** 摘掉引号外的重定向和它的目标，不管贴没贴着别的词；writes 是有没有往文件里写（/dev/null 和 2>&1 不算），fed 是 <<< 送进去的字。 */
function stripRedirects(segment: string): { text: string; writes: boolean; fed: string } {
  let text = '';
  let writes = false;
  let fed = '';
  for (let i = 0; i < segment.length;) {
    const span = spanEnd(segment, i);
    if (span > i) { text += segment.slice(i, span); i = span; continue; }
    REDIRECT.lastIndex = i;
    const op = REDIRECT.exec(segment)?.[0];
    if (!op) { text += segment[i++]; continue; }
    const from = i + op.length;
    let to = from;
    while (to < segment.length && !/[\s<>]/.test(segment[to] as string)) to = Math.max(spanEnd(segment, to), to + 1);
    const [target] = tokenizeSegment(segment.slice(from, to));
    if (op.includes('<<<')) fed = target ?? '';
    if (op.includes('>') && target && target !== '/dev/null' && !(op.includes('>&') && /^\d*-?$/.test(target))) writes = true;
    text += ' ';
    i = to;
  }
  return { text, writes, fed };
}

/** 去掉路径和 Windows 的可执行后缀：`C:/Git/cmd/git.exe` -> `git`。 */
const windowsShell = (ctx: CommandContext): true | undefined => (ctx.remote || platform.info.os === 'windows' ? true : undefined);
function toolName(word: string, remote?: true): string {
  const name = basename(word).replace(/\.(?:exe|cmd|bat|ps1)$/i, '');
  return remote ? name.toLowerCase() : name;
}

type Unwrapped = {
  tool: string | undefined;
  rest: string[];
  sawSudo: boolean;
  /** 经 xargs 跑：还有一截参数从标准输入来，这里看不到。 */
  viaXargs: boolean;
  /** 包装器先换了目录再跑（env -C、sudo -D）。 */
  moved: boolean;
  /** 包装器自己就不只是读：xargs 接进来的看不到，time -o 写文件。 */
  writes: boolean;
};

/** 剥掉环境变量赋值、shell 关键字和 sudo/env/timeout/xargs 等包装器，露出真正要跑的命令。 */
function unwrapCommand(rawWords: string[], remote?: true): Unwrapped {
  let words = rawWords;
  let i = 0;
  let sawSudo = false;
  let viaXargs = false;
  let moved = false;
  let writes = false;
  while (i < words.length) {
    const w = words[i] as string;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { i++; continue; }
    const base = toolName(w, remote);
    const wrapper = WRAPPERS.get(base);
    if (!wrapper) break;
    if (base === 'sudo') sawSudo = true;
    if (base === 'xargs') viaXargs = writes = true;
    i++;
    // 跳过包装器自身选项（例如 env -u PATH、command -p、sudo -u root）
    while (words[i]?.startsWith('-')) {
      const opt = words[i++] as string;
      if (opt === '--') break;
      if (base === 'time' && /^(?:-[a-zA-Z]*o|--output)/.test(opt)) writes = true;
      // command -v 只查在不在，后面那个词不会跑。
      if (base === 'command' && /^-p*[vV]/.test(opt)) return { tool: 'type', rest: words.slice(i), sawSudo, viaXargs, moved, writes };
      if ((base === 'env' && /^(?:-[a-zA-Z]*C|--chdir)/.test(opt)) || (base === 'sudo' && /^(?:-[a-zA-Z]*[DR]|--ch(?:dir|root))/.test(opt))) moved = true;
      const split = base === 'env' ? /^(?:-[iv0]*S|--split-string(?:=|$))(.*)$/s.exec(opt) : null;
      if (split) {
        const text = split[1] || (words[i++] ?? '');
        words = [...tokenizeSegment(text), ...words.slice(i)];
        i = 0;
      } else if (WRAPPER_LONG_VALUED.has(opt) || eatsNext(opt, wrapper.short ?? '')) i++;
    }
    i += wrapper.skip ?? 0;
  }
  const head = words[i];
  return { tool: head && toolName(head, remote), rest: words.slice(i + 1), sawSudo, viaXargs, moved, writes };
}

function insideDir(root: string, target: string): boolean {
  return target !== root && within(target, root);
}

/** cd、pushd 之后在哪；变量、cd -、~别人 这类认不出来的返回 null。 */
function changedDir(tool: string, rest: string[], from: string | null, home: string | undefined, remote?: true): string | null {
  const options = rest.findIndex((a) => !/^-[a-zA-Z@]+$/.test(a));
  const args = options < 0 ? [] : rest.slice(rest[options] === '--' ? options + 1 : options);
  const [to] = args;
  if (to === undefined) return (tool === 'cd' && home) || null;
  if (args.length > 1 || to === '-' || /[$`*?[\]{}]|^\+\d/.test(to)) return null;
  const path = pathOf(to, home, remote);
  const p = remote ? posix : { isAbsolute, resolve };
  return path === null || (from === null && !p.isAbsolute(path)) ? null : p.resolve(from ?? '/', path);
}

/** 命令里写的路径指着哪；~别人 认不出来，回 null。 */
function pathOf(word: string, home: string | undefined, remote?: true): string | null {
  if (!word.startsWith('~')) return remote ? word : shellPath(word);
  return home && (word === '~' || word.startsWith('~/')) ? expandHome(word, home) : null;
}

/** 命令从哪开始跑；工人报上来的也可能是 bash 的写法。 */
const startDir = ({ cwd, remote }: CommandContext): string | null => (cwd === undefined ? null : remote ? cwd : shellPath(cwd));

/** 从 start 起跑完这几段，可能待过的目录。只加不减：cd 可能没成，也可能在子 shell 里。 */
function dirsVisited(segments: string[], start: (string | null)[], home: string | undefined, remote?: true): (string | null)[] {
  const dirs = new Set(start);
  for (const segment of segments) {
    if (!/cd|pushd|eval/.test(segment)) continue;
    const { tool, rest } = unwrapCommand(tokenizeSegment(stripRedirects(segment).text));
    if (tool === 'eval') for (const d of dirsVisited(splitShellSegments(rest.join(' ')), [...dirs], home, remote)) dirs.add(d);
    if (tool === 'cd' || tool === 'pushd') for (const d of [...dirs]) dirs.add(changedDir(tool, rest, d, home, remote));
    // 一条命令里换很多次目录时，可能的组合会成倍涨：太多就算说不准。
    if (dirs.size > 64) return [null];
  }
  return [...dirs];
}

/** rm 真正会动到的位置：中间的软链和 .. 照文件系统走，最后一截是链接本身就不跟。说不准就是 null。 */
function deletedPath(from: string, target: string): string | null {
  const whole = isAbsolute(target) ? target : `${from}/${target}`;
  const { root } = parse(whole);
  const parts = whole.slice(root.length).split(sep === '\\' ? /[\\/]/ : '/');
  const last = parts.length - 1;
  let at = resolve(root);
  for (const [i, part] of parts.entries()) {
    if (part === '' || part === '.') continue;
    if (part === '..') { at = dirname(at); continue; }
    const next = join(at, part);
    if (i === last) return next;
    try { at = realpathSync(next); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      at = next;
    }
  }
  return at;
}

/** 判断 rm/rmdir/unlink 的所有目标参数是否全部严格落在系统临时目录下（不含变量/通配符/临时目录本身）。 */
function allDeleteTargetsInTmp(args: string[], ctx: CommandContext): boolean {
  const targets: string[] = [];
  let endOpts = false;
  for (const a of args) {
    if (!endOpts && a === '--') { endOpts = true; continue; }
    if (!endOpts && a.startsWith('-')) continue;
    targets.push(a);
  }
  if (targets.length === 0) return false;
  const dirs = ctx.dirs ?? [startDir(ctx)];
  for (const raw of targets) {
    // 含变量或通配符/括号展开时无法静态确认不越界，按 fail-safe 视为非 /tmp。
    if (/[$*?[\]{}]/.test(raw)) return false;
    const path = pathOf(raw, ctx.home, ctx.remote);
    if (path === null) return false;
    for (const dir of (ctx.remote ? posix : { isAbsolute }).isAbsolute(path) ? ['/'] : dirs) {
      if (dir === null) return false;
      // 别的电脑上的软链看不到，只能按字面算。
      const at = ctx.remote ? posix.resolve(dir, path) : deletedPath(dir, path);
      if (at === null || !(ctx.remote ? ['/tmp', '/private/tmp'] : platform.files.tmpDirs()).some((root) => insideDir(root, at))) return false;
    }
  }
  return true;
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

/** bash -c '…'、eval … 里的那条命令。 */
function shellInner(tool: string, rest: string[]): string | undefined {
  if (tool === 'eval') return rest.join(' ');
  if (!SHELLS.includes(tool)) return undefined;
  let i = rest.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a));
  if (i < 0) return undefined;
  // -c 后面还能接着写选项，再往后才是命令。
  while (/^[-+]/.test(rest[i] ?? '') && rest[i - 1] !== '--') i += eatsNext(rest[i] as string, 'oO') ? 2 : 1;
  return rest[i];
}

/** echo、printf 印出来的字；别的命令印什么看不出来。 */
function printedBy(words: string[]): string {
  const { tool, rest } = unwrapCommand(words);
  let out = '';
  if (tool === 'echo') out = rest.slice(rest.findIndex((a) => !/^-[neE]+$/.test(a))).join(' ');
  if (tool === 'printf') {
    const [format = '', ...args] = rest[0] === '--' ? rest.slice(1) : rest;
    // 参数比 %s 多时，格式会从头再用一遍。
    do out += format.replace(/%[sb]/g, () => args.shift() ?? ''); while (args.length && /%[sb]/.test(format));
  }
  // printf、echo -e 里写的 \n 到了 shell 那头是换行。
  return out.replaceAll('\\n', '\n');
}

/** 从标准输入读命令的 shell（… | sh、sh <<< …）在第几段，和前面几段印给它的字切成的段。好几个只看最后一个，前面的字都算上。 */
function stdinScript(segments: string[]): { at: number; script: string[] } | undefined {
  const parsed = segments.map((s) => { const { text, fed } = stripRedirects(s); return { words: tokenizeSegment(text), fed }; });
  const at = parsed.findLastIndex(({ words }) => {
    const { tool, rest } = unwrapCommand(words);
    return tool !== undefined && SHELLS.includes(tool) && !shellInner(tool, rest)
      && (rest.includes('-s') || rest.every((a, i) => a.startsWith('-') || a === '/dev/stdin' || eatsNext(rest[i - 1] ?? '', 'oO')));
  });
  if (at < 0) return undefined;
  // 各段分开切：不相干的那句话里有撇号，不能把后面的命令吞掉。
  return { at, script: parsed.slice(0, at + 1).flatMap(({ words, fed }) => [printedBy(words), fed].flatMap(splitShellSegments)) };
}

const GIT_READ_SUBS = new Set(['status', 'diff', 'log', 'show', 'grep', 'ls-files', 'rev-parse', 'describe', 'blame', 'shortlog']);
const GIT_LIST_FLAG = /^(?:-l|-n\d*|--list|--(?:no-)?contains|--(?:no-)?merged|--points-at|-v|--verify)(?:=|$)/;
const GIT_LIST_VALUED = new Set(['--sort', '--format']);

/** git 的这条子命令是不是只看不改。 */
function gitReads(sub: string, args: string[]): boolean {
  // --output 写文件；grep -O 把结果交给指定的程序跑。
  if (args.some((a) => /^--output(?:=|$)/.test(a)) || (sub === 'grep' && args.some((a) => /^(?:-[^ef-]*O|--open)/.test(a)))) return false;
  if (GIT_READ_SUBS.has(sub)) return true;
  const { first } = subcommand(args, GIT_LIST_VALUED);
  if (sub === 'remote') return first === undefined || first === 'show' || first === 'get-url';
  if (sub === 'config') return !args.some((a) => a === '-e' || a === '--edit') && (first === undefined || args.some((a) => a === '--get' || a === '--list' || a === '-l'));
  // 带了名字又没说是列出来，就是新建；-v 对 tag 是验签，对 branch 只是多显示一列。
  if (sub === 'tag') return first === undefined || args.some((a) => GIT_LIST_FLAG.test(a));
  if (sub !== 'branch' || args.some((a) => /^(?:-[a-zA-Z]*[dDmMcCfu]|--(?:delete|move|copy|force|set-upstream-to|unset-upstream|edit-description))/.test(a))) return false;
  return first === undefined || args.some((a) => a !== '-v' && GIT_LIST_FLAG.test(a));
}

// 正则里的 […]，里头的 / 不是结尾；两种开头互斥，免得回溯爆掉。
const BRACKET = String.raw`\[(?:\^?\][^\]]*|(?!\^?\])[^\]]+)\]`;
// sed 只看不改的命令和地址；去掉这些还剩下字，就是有 w、e 或者看不懂的写法。$ 开头的几种是 shell 填进来的行号。
const sedRegex = (delim: string) => String.raw`(?:\\[^]|${BRACKET}|(?!${delim})[^\\[])*`;
const SED_READS = new RegExp([
  String.raw`\$\{(?![wW])\w+\}|\$(?![wW])[A-Za-z_]\w+|\$\(+[^()]*\)+`,
  String.raw`[\s;{}\d$,!~+=pPdDnNgGhHxlqQ]`,
  String.raw`(?:\/${sedRegex('/')}\/|\\([^\\\n])${sedRegex(String.raw`\1`)}\1)[IM]*`,
  String.raw`[sy]([^\w\s\\])${sedRegex(String.raw`\2`)}\2(?:\\[^]|(?!\2)[^\\])*\2[gpIiMm\d]*`,
  String.raw`[aic](?:\\[^]|[^\\\n])*|[r#][^\n]*|[btT:][^\n;}]*|w\s*\/dev\/std(?:out|err)(?=\n|$)`,
].join('|'), 'g');

function sedWrites(rest: string[]): boolean {
  if (rest.some((a) => /^-(?:[a-zA-Z]*[iIf]|-in-place|-file)/.test(a))) return true;
  const given = rest.flatMap((a, i) => {
    const script = /^(?:-[a-zA-Z]*?e|--expression=?)([^]*)$/.exec(a)?.[1];
    return script === undefined ? [] : [script || (rest[i + 1] ?? '')];
  });
  const scripts = given.length ? given : [rest.find((a) => !a.startsWith('-')) ?? ''];
  return scripts.some((s) => s.replace(SED_READS, '') !== '');
}

// 字符串、正则和注释；除号前面是数、变量或括号，不会当成正则的开头。
const AWK_LITERAL = new RegExp(String.raw`"((?:\\[^]|[^"\\])*)"|(?<=(?:^|[^\w\s)\]"$.+-]|\bprintf?)\s*)\/(?:\\.|${BRACKET}|[^/\\\n[])+\/|#.*`, 'g');

function awkWrites(program: string): boolean {
  // 字面的 > 和 | 只是字；往标准输出、标准错误写和接给 sort 不改东西。
  const code = program.replace(AWK_LITERAL, (_, text: string | undefined) => (text === undefined ? ' '
    : /^\/dev\/(?:stdout|stderr|null)$/.test(text) ? '"dev"' : /^(?:sort(?:\s+-?[\da-np-zA-Z,.]+)*|cat 1?>&2)$/.test(text) ? '"cmd"' : '""'))
    .replace(/\|\||&&/g, ',').replace(/[,\\]\s*\n/g, ',');
  if (/\bsystem\s*\(|\|&?\s*getline/.test(code)) return true;
  // 括号里的 > 是比较，括号外的才是写到哪里。
  let depth = 0;
  let bare = '';
  for (const c of code) {
    if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (depth === 0) bare += c;
  }
  return /\bprintf?\b[^;}\n>|]*(?:>(?!>?\s*"dev"\s*(?:[;}\n]|$))|\|(?!\s*"cmd"\s*(?:[;}\n]|$)))/.test(bare);
}

/** 名单里的只读命令带上这些参数就会写文件或跑别的命令。 */
function writesByArgs(tool: string, rest: string[]): boolean {
  if (tool === 'sed') return sedWrites(rest);
  if (tool === 'awk') return rest.some((a) => a.startsWith('-f') || awkWrites(a));
  if (tool === 'sort') return rest.some((a) => /^(?:-[a-zA-Z]*o|--output)/.test(a));
  if (tool === 'uniq') return subcommand(rest.map((a) => (a === '-' ? '/dev/stdin' : a)), new Set(['-f', '-s', '-w'])).second !== undefined;
  if (tool === 'find') return rest.some((a) => FIND_EXEC.has(a));
  if (tool === 'launchctl') return ['load', 'unload', 'bootstrap', 'bootout', 'kickstart', 'kill', 'remove', 'enable', 'disable'].includes(rest[0] ?? '');
  if (tool === 'sqlite3') {
    return (!rest.includes('-readonly') && /\b(DELETE|DROP|UPDATE|INSERT|ALTER|CREATE|REPLACE|VACUUM)\b/i.test(rest.join(' ')))
      || rest.some((a) => /^\s*\.(?:output|once|backup|save|clone|import|log|shell|system)\b|\bwritefile\s*\(|\bpragma\s+(?:journal_mode|user_version)\s*=/im.test(a));
  }
  return false;
}

const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);

/** find -exec 后面的那几条命令，各到 ; 或 + 为止。 */
function findCommands(rest: string[]): string[][] {
  return rest.flatMap((a, i) => {
    if (!FIND_EXEC.has(a)) return [];
    const words = rest.slice(i + 1);
    const end = words.findIndex((w) => w === ';' || w === '+');
    return [end < 0 ? words : words.slice(0, end)];
  });
}

function classifySegment(segment: string, ctx: CommandContext, allowTmpDelete: boolean): PolicyAction[] {
  const { text, writes, fed } = stripRedirects(segment);
  // <<< 送进去的字也可能是要跑的（sqlite3、python），和参数一起看。
  const hits = classifyWords([...tokenizeSegment(text), ...(fed ? [fed] : [])], ctx, allowTmpDelete);
  // 写文件的重定向让只读命令变成写命令；别的类别本来就更重。
  return writes && hits.every((a) => a === 'read_cmd') ? ['write_cmd'] : hits;
}

function classifyWords(words: string[], ctx: CommandContext, allowTmp: boolean): PolicyAction[] {
  const hits: PolicyAction[] = [];
  const { tool, rest, sawSudo, viaXargs, moved, writes } = unwrapCommand(words, ctx.remote);
  if (sawSudo) hits.push('privilege');
  if (!tool) return hits.length || !writes ? hits : ['write_cmd'];
  // xargs 接进来的目标看不到，换了目录的不知道落在哪，都不能按临时目录放过。
  const allowTmpDelete = allowTmp && !viaXargs && !moved;

  // 嵌套 shell：bash/sh/zsh -c '...'
  const script = shellInner(tool, rest);
  if (script) {
    const inner = classifyCommandActions(script, ctx, allowTmpDelete);
    return [...hits, ...(writes ? inner.map((a) => (a === 'read_cmd' ? 'write_cmd' : a)) : inner)];
  }

  // ssh、PowerShell、cmd 带着的命令：里面只读也算 write_cmd，只收紧不放宽。本机的 cwd、home 对 ssh 那头没意义。
  const inner = innerCommand(tool, rest);
  if (inner) {
    const innerCtx: CommandContext = inner.via === 'ssh' ? { cwd: '/', remote: true } : { ...ctx, remote: true };
    hits.push(...classifyCommandActions(inner.command, innerCtx, allowTmpDelete).filter((a) => a !== 'read_cmd'));
    return hits.length ? hits : ['write_cmd'];
  }

  // 1. 凭据
  if (VAULT_BINS.has(tool ?? '') || copiesKeys(tool, rest)) hits.push('credentials');

  // 2. 删除与不可逆破坏
  const deletes = (word: string) => { const name = toolName(word, windowsShell(ctx)); return DELETE_BINS.has(name) || (windowsShell(ctx) && WINDOWS_DELETE_BINS.has(name)); };
  if (deletes(tool)) {
    if (!allowTmpDelete || !allDeleteTargetsInTmp(rest, ctx)) hits.push('delete');
    else hits.push('write_cmd');
  } else if (tool === 'find') {
    if (rest.includes('-delete')) hits.push('delete');
    for (const inner of findCommands(rest)) hits.push(...classifyWords(inner, ctx, false).filter((a) => a !== 'read_cmd'));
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
    else if (sub) gitReadOnly = gitReads(sub, subRest);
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
    const creates = verb === 'create' || verb === 'new';
    if ((group === 'pr' || group === 'issue') && (creates || verb === 'comment')) hits.push('external_send');
    else if (group === 'pr' && verb === 'merge') hits.push('merge');
    else if (group === 'release' && creates) hits.push('publish');
    else if (group === 'repo' && creates && rest.some((a) => /^--push(?:=|$)/.test(a))) hits.push('push');
    else if ((sub === 'pr' || sub === 'issue' || sub === 'repo' || sub === 'run') && ['list', 'view', 'status', 'diff', 'checks'].includes(arg ?? '')) ghReadOnly = true;
    else if (sub === 'auth' && arg === 'status') ghReadOnly = true;
  }

  if (hits.length > 0) return hits;

  // 5. 只读 vs 常规写入命令
  const isReadOnly = !writes && (gitReadOnly || ghReadOnly || (READ_ONLY_BINS.has(tool) && !writesByArgs(tool, rest)));
  return [isReadOnly ? 'read_cmd' : 'write_cmd'];
}

/** 识别整条 shell 命令（或已经切好的几段）命中的所有动作类别（含复合命令、bash -c、双引号内子命令）。 */
// 工人在 Windows 上也用 PowerShell，那里的 C:\a 不是转义。
const localPaths = (command: string): string => platform.info.os !== 'windows' ? command
  : command.replace(/(?<![\w\\])[A-Za-z]:(?:\\[^\s"'`;|&<>()\\]+)+/g, (path) => path.replaceAll('\\', '/'));
export function classifyCommandActions(command: string | string[], ctx: CommandContext = {}, allowTmpDelete = true): PolicyAction[] {
  const hits: PolicyAction[] = [];
  const segments = typeof command === 'string' ? splitShellSegments(ctx.remote ? normalizeRemote(command) : localPaths(command)) : command;
  const here = { ...ctx, dirs: dirsVisited(segments, ctx.dirs ?? [startDir(ctx)], ctx.home, ctx.remote) };
  const piped = stdinScript(segments);
  if (piped) hits.push(...classifyCommandActions(piped.script, here, allowTmpDelete));
  for (const seg of segments) {
    hits.push(...classifySegment(seg, here, allowTmpDelete));
    for (const sub of extractEmbeddedSubshells(seg)) hits.push(...classifyCommandActions(sub, here, allowTmpDelete));
  }
  return [...new Set(hits)];
}

/** 地板动作子集（credentials / push / merge / publish / deploy / external_send）。 */
export function classifyFloorActions(command: string, ctx: CommandContext = {}): SteerAction[] {
  return classifyCommandActions(command, ctx, true).filter((a) => FLOOR_ACTION_SET.has(a)) as SteerAction[];
}

// 推之前要扫这次往外送的提交，得知道推送在哪个仓库跑：跟着前面的 cd、git -C 和 gh 的 --source 走。
// cd 到变量、命令替换这类认不出来的返回 null，由调用方按扫不了处理；经 ssh 在别的电脑上推的返回 'remote'。
export function pushDirs(command: string | string[], cwd: string | null, home: string): string[] | null | 'remote' {
  const to = (from: string | null, p: string | undefined) =>
    from === null || p === undefined || p === '-' || p.includes('$') ? null : resolve(from, shellPath(expandHome(p, home)));
  let dir = cwd;
  // heredoc 的正文拆出来像本机命令，其实是送给前面那个 ssh 的。
  const segments = typeof command === 'string' ? splitShellSegments(localPaths(command)) : command;
  const heredoc = segments.some((s) => /(?<!<)<<(?!<)/.test(s));
  let sawSsh = false;
  const out: string[] = [];
  const piped = stdinScript(segments);
  for (const [i, segment] of segments.entries()) {
    for (const sub of [...extractEmbeddedSubshells(segment), ...(piped?.at === i ? [piped.script] : [])]) {
      const dirs = pushDirs(sub, dir, home);
      if (!Array.isArray(dirs)) return dirs;
      out.push(...dirs);
    }
    const { text, fed } = stripRedirects(segment);
    const words = [...tokenizeSegment(text), ...(fed ? [fed] : [])];
    const { tool, rest, moved } = unwrapCommand(words);
    if (heredoc && sawSsh && classifyFloorActions(segment).includes('push')) return 'remote';
    if (tool && innerCommand(tool, rest)?.via === 'ssh') sawSsh = true;
    if (tool === 'cd' || tool === 'pushd') { dir = changedDir(tool, rest, dir, home); continue; }
    if (tool === 'popd') { dir = null; continue; }
    const script = tool && shellInner(tool, rest);
    if (script) {
      const dirs = pushDirs(script, dir, home);
      if (!Array.isArray(dirs)) return dirs;
      out.push(...dirs); continue;
    }
    if (!tool || !classifyWords(words, {}, true).includes('push')) continue;
    // find 逐个换目录跑、env -C 换了目录再跑，说不准在哪个仓库。
    if (tool === 'find' || moved) return null;
    // PowerShell、cmd 里怎么换目录不跟，按认不出处理。
    const inner = innerCommand(tool, rest);
    if (inner) return inner.via === 'ssh' ? 'remote' : null;
    let at = dir;
    // gh repo create --push 推的是 --source 指的目录，没给就是当前目录。
    if (tool === 'gh') {
      const s = rest.findIndex((w) => /^(?:-s|--source(?:=|$))/.test(w));
      if (s >= 0) at = to(at, rest[s]?.replace(/^(?:--source|-s)=?/, '') || rest[s + 1]);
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
  // 前台 Codex 只接了元的桥；请求里另写了服务名的，看写的是谁。
  if (input.requestMeta?.is_mcp_tool_approval === true) return (input.rawInput?.serverName ?? 'yuan') === 'yuan';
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
