import { spawn, spawnSync, type ChildProcessWithoutNullStreams, type SpawnSyncReturns } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, openSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const POWERSHELL = join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
export const systemExe = (name: string): string => join(system32, name);

type Reply = { ready?: true; id?: number; error?: string; result?: unknown; empty?: number };
type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void };
type Live = { child: ChildProcessWithoutNullStreams; pending: Map<number, Pending>; pipe: string; /** 助手起好之前没有。 */ fd?: number; queue: string[] };
let live: Live | undefined;
let seq = 0;
const onEmpty = new Set<(group: number) => void>();

/** 有话没回时才拖住 node，平时不拖。 */
function hold({ child, pending }: Live): void {
  for (const it of [child, child.stdin, child.stdout, child.stderr] as unknown as { ref(): void; unref(): void }[]) if (pending.size) it.ref(); else it.unref();
}

function start(): Live {
  const pipe = `yuan-host-${randomUUID()}`;
  const child = spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('./host.ps1', import.meta.url)), pipe], { windowsHide: true });
  const me: Live = { child, pending: new Map(), pipe: `\\\\.\\pipe\\${pipe}`, queue: [] };
  let rest = ''; let errors = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { errors = (errors + chunk).slice(-2000); });
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = (rest + chunk).split('\n'); rest = lines.pop() ?? '';
    for (const line of lines) if (line.startsWith('{')) take(me, JSON.parse(line) as Reply);
  });
  const lost = (why: string) => {
    if (live === me) live = undefined;
    for (const p of me.pending.values()) p.reject(new Error(`Windows 助手进程没在跑：${why}`));
    me.pending.clear();
    if (me.fd !== undefined) closeSync(me.fd);
    me.fd = undefined;
  };
  child.stdin.on('error', () => {}); // 它退了会 EPIPE，原因由下面的 close 报。
  child.once('error', (error) => lost(error.message));
  child.once('close', (code) => lost(errors.trim() || `退出码 ${code}`));
  return me;
}

function take(me: Live, reply: Reply): void {
  if (reply.ready) {
    me.fd = openSync(me.pipe, constants.O_WRONLY);
    for (const line of me.queue.splice(0)) writeSync(me.fd, line);
    return;
  }
  if (reply.empty !== undefined) { for (const tell of onEmpty) tell(reply.empty); return; }
  const p = me.pending.get(reply.id as number);
  me.pending.delete(reply.id as number);
  hold(me);
  if (reply.error !== undefined) p?.reject(new Error(reply.error)); else p?.resolve(reply.result);
}

/** 常驻的 PowerShell 助手：管 Job 对象、撑着不睡。core 退了它的标准输入就断，跟着退，Job 里的进程一起没。
 *  op：assign { pid, since }、kill { group }、killExcept { group, keep: 留着的 pid }、count { group }、awake { kind: 'busy' | 'plugged', on }。死了下次调用重新起。 */
export const host = {
  /** 起好了，说的话它马上收得到。 */
  hot: (): boolean => live?.fd !== undefined,
  warm(): void { void host.call('ping').catch((error: unknown) => { console.error(error); }); },
  call(op: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const me = live ??= start();
    const id = ++seq;
    return new Promise((resolve, reject) => {
      me.pending.set(id, { resolve, reject });
      hold(me);
      // 走标准输入的话，一拍里只有第一句当场发得出去，后面的要等事件循环：刚起的进程晚进 Job，它的后代就漏了；同步等着它停的也等不到。
      const line = `${JSON.stringify({ ...args, id, op })}\n`;
      if (me.fd === undefined) me.queue.push(line); else writeSync(me.fd, line);
    });
  },
  /** 一组里最后一个进程退了。 */
  onEmpty(tell: (group: number) => void): void { onEmpty.add(tell); },
};

// 5.1 默认按本地代码页说话；读标准输入自己开流，[Console]::In 同样按代码页解。
const PRELUDE = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=New-Object Text.UTF8Encoding $false; $OutputEncoding=[Console]::OutputEncoding\n";
const READ_INPUT = '$stdin=(New-Object IO.StreamReader([Console]::OpenStandardInput(),(New-Object Text.UTF8Encoding $false))).ReadToEnd()\n';
const argv = (script: string, sta = false) => ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', ...(sta ? ['-STA'] : []), '-Command', PRELUDE + script];

/** 跑一段一次性的 PowerShell（系统自带那个，绝对路径）。input 走标准输入，不进命令行，脚本里用 $stdin 拿。脚本出错就抛它的报错。 */
export function powershell(script: string, o: { input?: string; timeoutMs?: number; sta?: boolean } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(POWERSHELL, argv((o.input === undefined ? '' : READ_INPUT) + script, o.sta), { windowsHide: true, ...(o.timeoutMs && { timeout: o.timeoutMs }) });
    let out = ''; let errors = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { out += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { errors += chunk; });
    child.stdin.on('error', () => {}); // 脚本没读完就退会 EPIPE，结果看退出码。
    child.stdin.end(o.input ?? '');
    child.once('error', reject);
    child.once('close', (code, signal) => { if (code === 0) resolve(out); else reject(new Error(errors.trim() || (signal ? `PowerShell 跑了 ${o.timeoutMs} 毫秒没完` : `PowerShell 退出码 ${code}`))); });
  });
}

/** 同一件事，同步等结果；起一次要半秒多，只给非同步不可的地方用。 */
export const powershellSync = (script: string): SpawnSyncReturns<string> => spawnSync(POWERSHELL, argv(script), { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
