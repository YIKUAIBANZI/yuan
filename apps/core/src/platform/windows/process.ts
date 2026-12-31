import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { FILTERS } from '../filters.ts';
import type { Child, LaunchOptions, ProcessPort } from '../types.ts';
import { host, powershellSync, systemExe } from './host.ts';
import { dirsOf, isFile, shell } from './shell.ts';

type Launch = { command: string; args: string[]; windowsVerbatimArguments: boolean };
/** CreateProcess 只会起 .exe：名字先按 PATHEXT 找到文件，npm 的垫片换成真程序，js 交给 node，剩下的批处理走 cmd。 */
export function launch(command: string, args: string[], env: NodeJS.ProcessEnv = process.env): Launch {
  const file = shell.find(command, dirsOf(env.PATH ?? env.Path)) ?? command;
  if (/\.[cm]?js$/i.test(file)) return { command: process.execPath, args: [file, ...args], windowsVerbatimArguments: false };
  if (!/\.(cmd|bat)$/i.test(file)) return { command: file, args, windowsVerbatimArguments: false };
  // 批处理里的 %* 会让 cmd 把参数再解析一遍，所以参数转义两层，文件名一层。
  const line = [caret(file.replaceAll('/', '\\')), ...args.map((arg) => caret(caret(quote(arg))))].join(' ');
  return { command: systemExe('cmd.exe'), args: ['/d', '/s', '/c', `"${line}"`], windowsVerbatimArguments: true };
}
const quote = (arg: string): string => `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
const caret = (text: string): string => text.replace(/([()\][%!^"`<>&|;, *?])/g, '^$1');

type Group = { /** 进没进 Job；没进成的只能按父子关系杀。 */ joined: Promise<boolean>; inJob?: true; killing?: Promise<void> };
const groups = new Map<number, Group>();
host.onEmpty((group) => { groups.delete(group); });

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
};
const taskkill = (pid: number) => { spawnSync(systemExe('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); };

/** 组长退了、后代还在的，只有 Job 知道。 */
function endJob(group: number): Promise<void> | undefined {
  const g = groups.get(group);
  if (!g) return undefined;
  if (g.killing) return g.killing;
  // 已经进了的当场就发：调用方可能同步等着，或者接着就退，轮不到 then。
  const sent = g.inJob ? host.call('kill', { group }) : g.joined.then(async (joined) => { if (joined) await host.call('kill', { group }); else if (alive(group)) taskkill(group); });
  return g.killing = sent.then(() => {})
    .catch((error: unknown) => { console.error(error); if (alive(group)) taskkill(group); }).finally(() => { if (groups.get(group) === g) groups.delete(group); });
}
// 进了 Job 的交给助手，十几毫秒就没了；调用方这时退了，助手跟着退，Job 里的一样没。
// taskkill 起一次就要四百多毫秒，还卡住整个 core，只在助手指望不上时用。
function kill(group: number): void {
  const mine = groups.has(group);
  void endJob(group);
  // 助手热着，还没进 Job 的也马上就进，排在后面的 kill 跟着就到。
  if (!(mine && host.hot()) && alive(group)) taskkill(group);
}
/** 调用方可能接着就退，等不到助手：没进 Job 的当场杀。 */
function terminateSync(group: number): void {
  const inJob = groups.get(group)?.inJob;
  void endJob(group);
  if (!inJob && alive(group)) taskkill(group);
}
// Git Bash 起的进程都在它自己的 /proc 里，标准输入接没接着管道也看得到。别的进程不会是管道下游的过滤器。
const LIST = 'for d in /proc/[0-9]*; do [ -p $d/fd/0 ] || continue; read -r w < $d/winpid; read -r e < $d/exename; echo "$w ${e##*/}"; done 2>/dev/null';
function fedByPipe(): number[] {
  const out = spawnSync(shell.bash(), ['-c', LIST], { encoding: 'utf8', windowsHide: true }).stdout;
  return out.split('\n').map((line) => line.split(' ')).flatMap(([pid, name = '']) => (FILTERS.has(name.replace(/\.exe$/, '')) ? [Number(pid)] : []));
}
function killWorking(group: number): void {
  const g = groups.get(group);
  if (!g) { kill(group); return; }
  const keep = fedByPipe();
  g.joined.then((joined) => (joined ? host.call('killExcept', { group, keep }) : kill(group)))
    .catch((error: unknown) => { console.error(error); kill(group); });
}
async function terminate(group: number): Promise<void> {
  await endJob(group);
  if (alive(group)) taskkill(group);
  for (let i = 0; i < 200 && alive(group); i++) await delay(10);
  if (alive(group)) throw new Error('无法确认工人进程组已退出');
}

function processInfo(pid: number, field: string): string | null {
  if (!alive(pid)) return '';
  const r = powershellSync(`$p=Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { [string](${field}) }`);
  return r.status === 0 ? r.stdout.trim() : null;
}
// 读不到命令行的是别的用户或系统的进程，给个名字，比得出不是自己的就行。
const COMMAND = 'if ($p.CommandLine) { $p.CommandLine } else { $p.Name }';

let own = '';

export const proc: ProcessPort = {
  warm: () => host.warm(),
  startGroup<In extends 'pipe' | 'ignore'>(command: string, args: string[], options: LaunchOptions<In>) {
    const { command: file, args: rest, windowsVerbatimArguments } = launch(command, args, options.env);
    const since = Date.now() - 1000; // 编号会被系统重用：比它早起的进程不是它的后代。
    const child = spawn(file, rest, { ...options, windowsHide: true, windowsVerbatimArguments }) as unknown as Child<In>;
    const { pid } = child;
    if (pid === undefined) return child;
    const g: Group = { joined: host.call('assign', { pid, since }).then((live) => {
      if (live) g.inJob = true; else if (groups.get(pid) === g) groups.delete(pid);
      return live === true;
    }, (error: unknown) => { console.error(error); return false; }) };
    groups.set(pid, g);
    return child;
  },
  run<In extends 'pipe' | 'ignore'>(command: string, args: string[], options: LaunchOptions<In>) {
    const { command: file, args: rest, windowsVerbatimArguments } = launch(command, args, options.env);
    return spawn(file, rest, { ...options, windowsHide: true, windowsVerbatimArguments }) as unknown as Child<In>;
  },
  // 不在这里找，SDK 会经 cmd 去起，命令不存在也算起成了，只看得到「马上退了」。
  direct(command, args, env) {
    const file = shell.find(command, dirsOf(env.PATH ?? env.Path)) ?? (isFile(command) ? command : undefined);
    if (!file) throw Object.assign(new Error(`spawn ${command} ENOENT`), { code: 'ENOENT' });
    return /\.[cm]?js$/i.test(file) ? { command: process.execPath, args: [file, ...args] } : { command: file, args };
  },
  runSync(command, args, options) {
    const { command: file, args: rest, windowsVerbatimArguments } = launch(command, args, options.env);
    return spawnSync(file, rest, { ...options, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments });
  },
  exists(group) {
    if (!Number.isSafeInteger(group) || group <= 1) throw new Error('工人进程组编号无效');
    const g = groups.get(group);
    return (g !== undefined && !g.killing) || alive(group);
  },
  terminate,
  terminateSync,
  kill,
  killWorking,
  commandOf: (pid) => processInfo(pid, `$(${COMMAND})`),
  startedAt(pid) {
    if (pid === process.pid && own) return own; // 问一次要一秒多，自己的不会变。
    const at = processInfo(pid, '$p.CreationDate.ToUniversalTime().Ticks');
    if (at === null) throw new Error(`查不了进程 ${pid} 是什么时候起的`);
    if (pid === process.pid) own = at;
    return at;
  },
  portHolders(port) {
    const r = powershellSync(`$ids=@(Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
foreach ($id in $ids) { $p=Get-CimInstance Win32_Process -Filter "ProcessId=$id"; "$id\`t$($p.Name)" }`);
    if (r.status !== 0) return null;
    return r.stdout.split(/\r?\n/).filter(Boolean).map((line) => ({ pid: Number(line.split('\t', 1)[0]), name: line.slice(line.indexOf('\t') + 1) }));
  },
};
