import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, posix, relative, sep } from 'node:path';

/** 给模型和看板看的写法：分隔符一律正斜杠。 */
export const slashed = (path: string): string => (sep === '\\' ? path.replaceAll('\\', '/') : path);

/** path 就是 root 或在它下面。Windows 上 relative 本来就不分大小写，跨盘会回绝对路径。 */
export function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** 真实路径。Windows 上连大小写也换成磁盘上的，写成 c:/users 的才和列目录得来的一样。 */
export const realPath: (path: string) => string = sep === '\\' ? realpathSync.native : realpathSync;

/** 指着同一处。git 印出来的是正斜杠，盘符大小写也不一定一样，不能直接比字符串。 */
export const samePath = (a: string, b: string): boolean => relative(a, b) === '';

/** 给模型和看板看的路径：家目录写成 ~，一律正斜杠。 */
export function showPath(path: string, home = homedir()): string {
  if (!isAbsolute(path) || !within(path, home)) return slashed(path);
  const rel = relative(home, path);
  return rel === '' ? '~' : `~/${slashed(rel)}`;
}

/** 认 ~、~/、~\ 开头的，别的原样回。 */
export function expandHome(text: string, home = homedir()): string {
  if (text === '~') return home;
  return text.startsWith('~/') || (sep === '\\' && text.startsWith('~\\')) ? join(home, text.slice(2)) : text;
}

/** 命令叫什么：去掉目录，Windows 上再去掉可执行文件的后缀。 */
export const programName = (command: string): string => (sep === '\\' ? basename(command).replace(/\.(exe|cmd|bat)$/i, '') : basename(command));

/** bash 命令里写的路径换成 node 认的。Git Bash 把 C: 盘写成 /c，/tmp 是它拿到的 TEMP。 */
export function shellPath(path: string, tmp = tmpdir()): string {
  if (sep !== '\\') return path;
  // 用 .. 走出 /tmp 的，在 bash 里到的是 Git 的安装目录，不是 TEMP 的上一层；没走出去的 .. 留着，中间可能有链接。
  const at = /^\/tmp\//.test(path) ? posix.normalize(path) : path;
  if (/^\/tmp(?=\/|$)/.test(at)) return tmp + path.slice(4).replaceAll('/', sep);
  return at.replace(/^\/([a-zA-Z])(?=\/|$)/, (_, drive: string) => `${drive.toUpperCase()}:/`).replace(/^([A-Z]:)\/{2,}/, '$1/');
}
