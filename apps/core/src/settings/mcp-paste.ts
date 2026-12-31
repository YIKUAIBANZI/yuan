// 主人贴进来的一段 → 要加的几台。认四种：链接、JSON 配置、一行命令、文档里给 Claude Code 和 Codex 的那句 mcp add。
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { platform } from '../platform/index.ts';
import { expandHome, programName } from '../platform/paths.ts';
import { remoteSpec, stdioSpec, type NewServer, type PastedSpec } from '../agent/mcp.ts';

// 工具在元这边叫 mcp__<服务名>__<工具名>：服务名里不能有连着的两个下划线，不然拆不回来。
const NAME = /^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/;
// oauth、login 只由 core 自己写：贴进来的带了也去掉。
export const pasted = z.union([stdioSpec, remoteSpec.omit({ oauth: true, login: true })]);
const UNKNOWN = '无法识别，请粘贴链接、命令或 JSON 配置';

// 链接里有辨识度的那段：去掉顶级域名和 www、mcp、api 这类通用词，取最后剩下的。
const GENERIC = new Set(['www', 'mcp', 'api', 'server', 'servers', 'app', 'remote', 'sse', 'gateway', 'com', 'co', 'net', 'org', 'io']);
// 这些命令只是启动器，名字取它跑的那个包。
const RUNNERS = new Set(['npx', 'bunx', 'uvx', 'pnpm', 'npm', 'yarn', 'node', 'bun', 'deno', 'python', 'python3', 'uv', 'pipx', 'docker']);
const SUBCOMMANDS = new Set(['run', 'exec', 'dlx', 'x', 'tool']);

// docker 的选项多半带一个值（-e KEY、-v /a:/b），不带的只有这些。
const DOCKER_FLAGS = /^(-[itdPq]+|--(rm|init|interactive|tty|detach|privileged|read-only|publish-all|quiet|no-healthcheck|sig-proxy|oom-kill-disable))$/;
// 包启动器写在包名前面的选项同理：不带值的是这些，另几个带的值就是包或项目目录，能当名字。
const LAUNCHER_FLAGS = /^(-[yqsv]+|--(yes|no(-.+)?|quiet|silent|verbose|offline|prefer-offline|prefer-online|ignore-existing|bun|isolated|refresh|frozen|locked))$/;
const NAMED_BY = /^(-m|-p|--(package|from|directory|project))$/;
// 直接跑脚本的：选项是给解释器的，没有密钥，多半也不带值。
const INTERPRETERS = new Set(['node', 'deno', 'bun', 'python', 'python3']);
const takesValue = (cmd: string, option: string) => /^(-\w|--[\w-]+)$/.test(option) && !INTERPRETERS.has(cmd)
  && !(cmd === 'docker' ? DOCKER_FLAGS.test(option) : LAUNCHER_FLAGS.test(option) || NAMED_BY.test(option));

const clean = (raw: string) => raw.replace(/[^A-Za-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
function nameOf(spec: PastedSpec): string {
  let raw: string;
  if ('url' in spec) {
    // IP 地址里没有能当名字的字。
    const { hostname } = new URL(spec.url), labels = /^[\d.]+$|^\[/.test(hostname) ? [] : hostname.split('.');
    if (labels.length > 1) labels.pop();
    raw = labels.filter((l) => !GENERIC.has(l)).at(-1) ?? labels.at(-1) ?? '';
  } else {
    const cmd = programName(spec.command);
    const pkg = RUNNERS.has(cmd) ? spec.args.find((a, i, all) => !a.startsWith('-') && !SUBCOMMANDS.has(a) && !PAIR.test(a) && !takesValue(cmd, all[i - 1] ?? '')) : undefined;
    raw = (pkg ?? cmd).split('/').at(-1)?.replace(/(.)@.*$/, '$1').replace(/^(mcp-server-|server-|mcp-)/, '').replace(/(-mcp-server|-mcp|-server)$/, '') ?? '';
  }
  return clean(raw) || 'mcp';
}

/** 照 shell 的规矩拆成一条条命令：引号、反斜杠、行尾续行、# 注释；没进引号的 ~ 换成主目录（起子进程时没有 shell 替它换）。 */
function commands(text: string): string[][] {
  const out: string[][] = [[]];
  let word: string | undefined; let quote = '';
  const end = () => { if (word !== undefined) out.at(-1)?.push(word); word = undefined; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"' && i + 1 < text.length && platform.shell.escapes(text[i + 1] as string, true)) word += text[++i] as string;
      else word += c;
    } else if (c === '"' || c === "'") { quote = c; word ??= ''; }
    else if (c === '\\') {
      const cr = text.startsWith('\r\n', i + 1) ? 1 : 0;
      if (text[i + 1 + cr] === '\n') i += 1 + cr;
      else word = (word ?? '') + (platform.shell.escapes(text[i + 1] ?? '', false) ? text[++i] ?? '' : c);
    } else if (c === '\n') { end(); out.push([]); }
    else if (/\s/.test(c)) end();
    else if (c === '#' && word === undefined) { while (i + 1 < text.length && text[i + 1] !== '\n') i++; }
    else if (c === '~' && word === undefined && (/^(\s|$)/.test(text.slice(i + 1, i + 2)) || expandHome(text.slice(i, i + 2)) !== text.slice(i, i + 2))) word = homedir();
    else word = (word ?? '') + c;
  }
  end();
  // 文档里常把提示符也抄上。
  return out.map((words) => (words[0] === '$' ? words.slice(1) : words)).filter((words) => words.length);
}

type Entry = [name: string | undefined, spec: unknown];
const PAIR = /^([A-Za-z_]\w*)=(.*)$/s;
const isUrl = (s: string | undefined) => /^https?:\/\/\S+$/.test(s ?? '');

const SHORT: Record<string, string> = { '-t': '--transport', '-s': '--scope', '-e': '--env', '-H': '--header' };
// 别的选项都带一个值，跳过去。
const FLAGS = new Set(['--client-secret']);
/** `claude mcp add …`、`codex mcp add …` 里 add 后面那些。选项写在名字前后都行；命令后面、-- 后面的原样归命令。 */
function mcpAdd(words: string[], json: boolean): Entry | undefined {
  const env: Record<string, string> = {}, headers: Record<string, string> = {};
  let name: string | undefined, url: string | undefined, command: string[] = [];
  const queue = [...words];
  while (queue.length) {
    const word = queue.shift() as string;
    if (word === '--' && name !== undefined) { command = queue.splice(0); break; }
    if (word.startsWith('-')) {
      if (word === '--') continue;
      const [, long, inline] = /^(--[^=]+)=(.*)$/s.exec(word) ?? [];
      const option = long ?? SHORT[word] ?? word;
      if (FLAGS.has(option)) continue;
      const value = inline ?? queue.shift() ?? '';
      if (option === '--url') url = value;
      if (option === '--env' || option === '--header') {
        const more = option === '--env' ? PAIR : /^([\w-]+):\s+(.*)$/s;
        const take = (v: string) => {
          const [, k, x] = (option === '--env' ? PAIR : /^([^:]+):\s*(.*)$/s).exec(v) ?? [];
          if (k) (option === '--env' ? env : headers)[k] = x as string;
        };
        take(value);
        // 这两个选项一次能跟好几个值。
        while (more.test(queue[0] ?? '')) take(queue.shift() as string);
      }
    } else if (name === undefined) name = word;
    else if (json) { try { return [name, JSON.parse(word)]; } catch { return undefined; } }
    else if (isUrl(word)) url = word;
    else { command = [word, ...queue.splice(0)]; break; }
  }
  if (name === undefined) return undefined;
  if (isUrl(command[0])) url = command[0];
  if (url !== undefined) return [name, { url, headers }];
  return command.length ? [name, { command: command[0], args: command.slice(1), env }] : undefined;
}

function commandLine(words: string[]): Entry | undefined {
  if (words[1] === 'mcp' && (words[2] === 'add' || words[2] === 'add-json')) return mcpAdd(words.slice(3), words[2] === 'add-json');
  if (words.length === 1 && isUrl(words[0])) return [undefined, { url: words[0] }];
  const at = words.findIndex((w) => !PAIR.test(w));
  const command = words[at];
  if (command === undefined) return undefined;
  const args = words.slice(at + 1);
  // 一个单词多半是服务的名字，不是命令。
  if (!RUNNERS.has(command) && !/^\.{0,2}\//.test(command) && !isAbsolute(command) && !(args.length && /^[\w.+-]+$/.test(command))) return undefined;
  return [undefined, { command, args, env: Object.fromEntries(words.slice(0, at).map((w) => (PAIR.exec(w) as RegExpExecArray).slice(1, 3))) }];
}

function read(text: string): Entry[] | undefined {
  if (!text.startsWith('{')) {
    const entries = commands(text).map(commandLine);
    return entries.every((e) => e !== undefined) ? entries : undefined;
  }
  let o: Record<string, unknown>;
  try { o = JSON.parse(text); } catch { return undefined; }
  if ('command' in o || 'url' in o) return [[undefined, o]];
  // VS Code 的 mcp.json 用 servers，别家多用 mcpServers。
  return Object.entries((o.mcpServers ?? o.servers ?? o) as object);
}

/** 不认得回一句原因。taken：这台能不能叫这个名字，已经有一台叫它，或目录里另有一家叫它（'catalog'）。name、token：主人在旁边填的，只贴一台时才用。 */
export function parsePaste(text: string, taken: (name: string, spec: PastedSpec) => boolean | 'catalog', own: { name?: string; token?: string } = {}): NewServer[] | string {
  const entries = read(text.trim());
  if (!entries) return UNKNOWN;
  if (!entries.length) return '配置中没有服务';
  const { name: named, token } = entries.length === 1 ? own : {};
  const used = new Set<string>();
  const out: NewServer[] = [];
  for (const [given, value] of entries) {
    const parsed = pasted.safeParse(value);
    if (!parsed.success) return `${given ?? '这一段'} 的格式无法识别，需要包含 command 或 url`;
    const spec = parsed.data;
    if (token && 'url' in spec) {
      spec.headers = { ...Object.fromEntries(Object.entries(spec.headers).filter(([k]) => k.toLowerCase() !== 'authorization')), Authorization: `Bearer ${token}` };
    }
    const title = named || (given !== undefined && !NAME.test(given) ? given : undefined);
    const base = named && NAME.test(named) ? named : given !== undefined ? (NAME.test(given) ? given : clean(given) || nameOf(spec)) : nameOf(spec);
    let name = base;
    // 末尾已经是 -数字的再隔一横：gmail-2 直接接数字成了 gmail-22，那是第 22 个 Gmail 账号的名字。
    for (let i = 2; used.has(name) || taken(name, spec); i++) name = `${base}${/-\d+$/.test(base) ? '-' : ''}${i}`;
    used.add(name);
    // 数字是给目录里那家让位才加的，主人不用看见。
    const label = title ?? (name !== base && taken(base, spec) === 'catalog' ? base : undefined);
    out.push({ name, spec, ...(label && { title: label }) });
  }
  return out;
}
