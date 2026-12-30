// ssh、PowerShell、cmd 的参数里藏着另一条命令，scp 一类把文件搬过机器：这里只负责取出那条命令和操作数，怎么判归 pdp.ts。
import { keyFile } from '../workers/secret-paths.ts';

export type InnerCommand = { via: 'ssh' | 'windows'; command: string };

const SSH_VALUED = 'BbcDEeFIiJLlmOoPpQRSWw';

/** 这个短选项吃不吃下一个词：`-Tp 22` 吃，`-p22` 的值已经贴着了。 */
export function eatsNext(word: string, valued: string): boolean {
  if (!/^-[^-]/.test(word)) return false;
  const at = [...word].findIndex((c, i) => i > 0 && valued.includes(c));
  return at > 0 && at === word.length - 1;
}

/** 从 i 起跳过 ssh 的选项，返回第一个不是选项的位置。 */
function skipSshOptions(args: string[], i: number): number {
  for (; args[i]?.startsWith('-'); i++) {
    if (args[i] === '--') return i + 1;
    if (eatsNext(args[i] as string, SSH_VALUED)) i++;
  }
  return i;
}

// 主机后面还能接着写选项；再往后的词 ssh 自己也是用空格接起来交给那边的 shell。
function sshCommand(args: string[]): string {
  const host = skipSshOptions(args, 0);
  return args.slice(skipSshOptions(args, host + 1)).join(' ');
}

// PowerShell 的选项名写个开头就认，另有几个固定缩写。
const POWERSHELL_VALUED = ['executionpolicy', 'ep', 'outputformat', 'of', 'inputformat', 'if', 'windowstyle', 'workingdirectory', 'wd', 'version', 'configurationname'];

function powershellCommand(args: string[]): string {
  for (let i = 0; i < args.length; i++) {
    const word = args[i] as string;
    const name = /^(?:--?|\/)([a-z]+)$/i.exec(word)?.[1]?.toLowerCase();
    if (!name) {
      if (word.startsWith('-')) continue;
      return args.slice(i).join(' ');
    }
    if ('command'.startsWith(name)) return args.slice(i + 1).join(' ');
    if (name === 'ec' || 'encodedcommand'.startsWith(name)) return Buffer.from(args[i + 1] ?? '', 'base64').toString('utf16le');
    if ('file'.startsWith(name)) return '';
    if (POWERSHELL_VALUED.some((v) => v.startsWith(name))) i++;
  }
  return '';
}

// 命令可以贴着 /c 写，/c 前面也可以贴着别的开关（/d/s/c）。
const CMD_RUN = /^(?:\/[^/ck]+)*\/[ck]/i;

function cmdCommand(args: string[]): string {
  const at = args.findIndex((a) => CMD_RUN.test(a));
  return at < 0 ? '' : [(args[at] as string).replace(CMD_RUN, ''), ...args.slice(at + 1)].join(' ').trim();
}

/** 参数里带着的那条命令；只登录、开隧道、跑脚本文件时是空串，不是这几个工具返回 undefined。 */
export function innerCommand(tool: string, args: string[]): InnerCommand | undefined {
  if (tool === 'ssh') return { via: 'ssh', command: sshCommand(args) };
  if (tool === 'tailscale' && args[0] === 'ssh') return { via: 'ssh', command: sshCommand(args.slice(1)) };
  if (tool === 'powershell' || tool === 'pwsh') return { via: 'windows', command: powershellCommand(args) };
  if (tool === 'cmd') return { via: 'windows', command: cmdCommand(args) };
  return undefined;
}

/** 把 Windows 的写法换成拆词器认得的：反斜杠路径、`{ … }` 代码块；Program Files 的空格在 cmd 里常常没有引号护着。 */
export function normalizeRemote(command: string): string {
  return command
    .replace(/\\(?=[A-Za-z0-9_.])/g, '/')
    .replace(/\$\{[^}]*\}|[{}]/g, (m) => (m.length > 1 ? m : ';'))
    .replace(/Program Files(?: \(x86\))?/gi, 'ProgramFiles');
}

const COPY_VALUED: Record<string, string> = { scp: 'cDFiJloPSX', sftp: 'BbcDFiJloPRSsX', rsync: 'efBTM@' };
const RSYNC_VALUED = new Set([
  'rsh', 'rsync-path', 'exclude', 'exclude-from', 'include', 'include-from', 'files-from', 'filter', 'password-file', 'log-file', 'log-file-format', 'out-format',
  'port', 'address', 'sockopts', 'bwlimit', 'timeout', 'contimeout', 'temp-dir', 'partial-dir', 'backup-dir', 'suffix', 'compare-dest', 'copy-dest', 'link-dest',
  'chmod', 'chown', 'usermap', 'groupmap', 'max-size', 'min-size', 'max-delete', 'max-alloc', 'block-size', 'modify-window', 'compress-level', 'compress-choice',
  'checksum-choice', 'checksum-seed', 'skip-compress', 'info', 'debug', 'remote-option', 'iconv', 'protocol', 'write-batch', 'only-write-batch', 'read-batch',
].map((name) => `--${name}`));
// 第一个斜杠前面有冒号就是远端；方括号里是 IPv6 地址。
const HOST = /^(?:[^/:[]*\[[^\]]*\]|[^/:]+):/;

/** scp、sftp、rsync 是不是在两台机器之间搬密钥。 */
export function copiesKeys(tool: string, args: string[]): boolean {
  if (!Object.hasOwn(COPY_VALUED, tool)) return false;
  const valued = COPY_VALUED[tool] as string;
  const operands: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === '--') { operands.push(...args.slice(i + 1)); break; }
    if (!a.startsWith('-')) operands.push(a);
    else if (eatsNext(a, valued) || (tool === 'rsync' && RSYNC_VALUED.has(a))) i++;
  }
  return operands.some((o) => HOST.test(o)) && operands.some((o) => keyFile(o.replace(HOST, '')));
}
