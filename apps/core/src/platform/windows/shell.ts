import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import type { ShellPort } from '../types.ts';

export const isFile = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() === true;
export const dirsOf = (path = ''): string[] => path.split(delimiter).filter(Boolean);

/** npm、pnpm 装的 .cmd 只是个垫片，最后那行 `"…%dp0%\包\入口" %*` 才是真程序；认不出来就是它自己。 */
function behindShim(path: string): string {
  if (!/\.(cmd|bat)$/i.test(path)) return path;
  const target = [...readFileSync(path, 'utf8').matchAll(/"(?:%~?dp0%?)\\([^"]+)"\s+%\*/gi)].at(-1)?.[1];
  const real = target && resolve(dirname(path), target);
  return real && /\.(exe|[cm]?js)$/i.test(real) && isFile(real) ? real : path;
}

function find(command: string, dirs: string[]): string | undefined {
  const names = extname(command) ? [command] : (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map((ext) => command + ext.toLowerCase());
  const at = isAbsolute(command) ? names : /[\\/]/.test(command) ? [] : dirs.flatMap((dir) => names.map((name) => join(dir, name)));
  const hit = at.find(isFile);
  return hit && behindShim(hit);
}

/** Git for Windows 装在哪：PATH 上的 git.exe 往上找，再看默认位置和安装包自带的那份。 */
function gitHome(): string | undefined {
  const onPath = dirsOf(process.env.PATH).filter((dir) => existsSync(join(dir, 'git.exe'))).flatMap((dir) => [dirname(dir), dirname(dirname(dir))]);
  const usual = [process.env.ProgramFiles && join(process.env.ProgramFiles, 'Git'), process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs', 'Git'), join(dirname(process.execPath), 'git')];
  return [...onPath, ...usual].find((dir): dir is string => !!dir && existsSync(join(dir, 'usr', 'bin', 'bash.exe')));
}
let found: string | undefined;
export const gitDir = (): string | undefined => (found ??= gitHome());
function gitBin(name: string): string {
  const dir = gitDir();
  if (!dir) throw new Error('没装 Git for Windows，跑不了命令。装好它（https://git-scm.com/download/win）再重启元。');
  return join(dir, 'usr', 'bin', name);
}

/** C:/a/b → /c/a/b：bash 的 PATH 用冒号分隔，里面写不了 C:。 */
const bashPath = (path: string): string => path.replaceAll('\\', '/').replace(/^([a-zA-Z]):/, (_, drive: string) => `/${drive.toLowerCase()}`);
const shQuote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

/** 普通用户建不了软链，所以每个名字两个小文件：没后缀的给 bash，.cmd 给 PowerShell 和 cmd，由它转给 bash 跑前一个。 */
const installShims: ShellPort['installShims'] = ({ dir, script, names }) => {
  mkdirSync(dir, { recursive: true });
  const put = (file: string, text: string) => {
    if (existsSync(file) && readFileSync(file, 'utf8') === text) return;
    writeFileSync(`${file}.${process.pid}`, text);
    renameSync(`${file}.${process.pid}`, file);
  };
  // 从 PowerShell 来的 PATH 里没有 sed、tr 这些，接在最后，不改别的命令谁先谁后。
  const sh = `#!/bin/sh\n# open 档的命令垫片，真正的内容在 floor.sh\nPATH=$PATH:/usr/bin\nfloor_script=${shQuote(bashPath(script))}\nfloor_node=${shQuote(bashPath(process.execPath))}\n. "$floor_script"\n`;
  // 批处理按本地代码页读，路径里有中文会读坏，那时从变量取；没装 Git 也先写下，装上重启就对了。
  const git = gitDir(); const bash = git && /^[ -~]*$/.test(git) ? shell.bash() : '%YUAN_BASH%';
  for (const name of names) {
    put(join(dir, name), sh);
    put(join(dir, `${name}.cmd`), `@"${bash}" "%~dp0${name}" %*\r\n`);
  }
  return bashPath(dir);
};

/** 桌面版把命令行按版本放：cli/2.6.7-x64-28499b3e75ea/opencode-cli.exe，升级后旧的可能还在。 */
function desktopOpenCode(): string | undefined {
  const root = join(process.env.APPDATA ?? '', 'rune-opencode.stable', 'cli');
  if (!existsSync(root)) return undefined;
  const newest = readdirSync(root).filter((name) => isFile(join(root, name, 'opencode-cli.exe'))).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1);
  return newest && join(root, newest, 'opencode-cli.exe');
}

export const shell: ShellPort = {
  // bin\bash.exe 是会改 PATH 的包装，不用。
  bash: () => gitBin('bash.exe'),
  sh: () => gitBin('sh.exe'),
  // System32 里也有 find、sort、tar，用法全不同：Git 的那套排在系统目录前面，用户自己的目录和垫片仍在最前。
  env(env) {
    const own = [dirname(gitBin('bash.exe'))]; const root = (process.env.SystemRoot ?? 'C:\\Windows').toLowerCase();
    const dirs = dirsOf(env.PATH).filter((dir) => dir.toLowerCase() !== own[0]?.toLowerCase());
    const at = dirs.findIndex((dir) => dir.toLowerCase().startsWith(root));
    dirs.splice(at < 0 ? dirs.length : at, 0, ...own);
    return { ...env, PATH: dirs.join(delimiter), MSYSTEM: 'MINGW64' };
  },
  python: 'python', // python.org 的安装包不带 python3
  // 从 PowerShell 敲的 git 过 .cmd 垫片，cmd 只收得到参数的第一行。
  workerNote: '提交说明有好几段的，每段一个 -m，别在一个引号里换行。\n',
  bashNote: '命令在 Git Bash 里跑，路径写 C:/…，不用反斜杠。',
  escapes: (next, quoted) => next === '"' || (!quoted && next === "'"),
  find,
  extraDirs: (home) => (home ? [['.local', 'bin'], ['AppData', 'Roaming', 'npm'], ['AppData', 'Local', 'pnpm'], ['.bun', 'bin'], ['.cargo', 'bin'], ['.openclaw', 'bin'], ['AppData', 'Local', 'Microsoft', 'WinGet', 'Links']].map((d) => join(home, ...d)) : []),
  inApp: (command) => (command === 'opencode' ? desktopOpenCode() : undefined),
  workerPath: (path) => path,
  envKeys: ['SystemRoot', 'SystemDrive', 'windir', 'COMSPEC', 'PATHEXT', 'USERPROFILE', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
    'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'TEMP', 'TMP', 'MSYSTEM', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'CLAUDE_CODE_GIT_BASH_PATH', 'YUAN_BASH'],
  installShims,
  vaultTools: ['cmdkey', 'vaultcmd'],
  shimsClaude: true,
};
