import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { chmod, mkdir, open } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
export type SandboxedTestResult = { result: 'pass' | 'fail' | 'sandbox_error' | 'timeout'; exitCode: number | null; outputTail: string };
// settings 不给就是 open 档：不进沙盒，直接用 /bin/sh 跑（不是登录 shell，PATH 里的垫片不会被挪后）。
// tailBytes：全量测试要从输出里认出挂了哪些文件，失败汇总比默认的 8K 长。
type Input = { command: string; cwd: string; settings?: unknown; env: Record<string,string>; timeoutMs?: number; tailBytes?: number; ticketId: string; dataDir: string; signal?: AbortSignal };
const TAIL_BYTES = 8192;
function tailText(tail: Buffer): string {
  let start = 0; while (start < tail.length && ((tail[start] ?? 0) & 0xc0) === 0x80) start++;
  return tail.subarray(start).toString('utf8');
}
function run(program: string, args: string[], input: Input, timeoutMs: number): Promise<{ code: number | null; output: string; timedOut: boolean; error: boolean }> {
  return new Promise((resolve) => {
    if (input.signal?.aborted) { resolve({ code: null, output: '测试已中止', timedOut: true, error: false }); return; }
    const child = spawn(program,args,{ cwd: input.cwd, env: input.env, stdio: ['ignore','pipe','pipe'], detached: true });
    let tail = Buffer.alloc(0); let timedOut = false; let closed = false; let killed = false; let code: number | null = null; let error = false; let grace: ReturnType<typeof setTimeout> | undefined;
    const max = input.tailBytes ?? TAIL_BYTES;
    const append = (chunk: Buffer) => { tail = chunk.length >= max ? Buffer.from(chunk.subarray(-max)) : Buffer.concat([tail.subarray(Math.max(0,tail.length + chunk.length - max)),chunk]); };
    child.stdout.on('data',append); child.stderr.on('data',append);
    const signal = (s: NodeJS.Signals) => { if (child.pid) { try { process.kill(-child.pid,s); } catch (e) { if (!(e instanceof Error && 'code' in e && e.code === 'ESRCH')) { error = true; append(Buffer.from('无法终止测试进程组')); } } } };
    const finish = () => { if (!closed || (timedOut && !killed)) return; clearTimeout(timer); clearTimeout(grace); input.signal?.removeEventListener('abort',abort); resolve({ code, output: tailText(tail), timedOut, error }); };
    const abort = () => {
      if (timedOut) return;
      timedOut = true; signal('SIGTERM');
      // 假设：TERM 宽限 250ms；即使组长先退出，也必须 KILL 留下的整个进程组。
      grace = setTimeout(() => { signal('SIGKILL'); killed = true; finish(); },250);
    };
    const timer = setTimeout(abort,timeoutMs);
    input.signal?.addEventListener('abort',abort,{ once: true });
    if (input.signal?.aborted) abort();
    child.once('error',(e) => { error = true; append(Buffer.from(e.message)); });
    child.once('close',(exitCode) => { closed = true; code = exitCode; finish(); });
  });
}
export async function runSandboxedTest(input: Input): Promise<SandboxedTestResult> {
  try {
    if (!/^[-a-zA-Z0-9_]+$/.test(input.ticketId)) throw new Error('无效票号');
    // 假设：预检和测试合计默认最多 10 分钟。
    const timeoutMs = input.timeoutMs ?? 10 * 60 * 1000; const deadline = Date.now() + timeoutMs;
    const verdict = (r: Awaited<ReturnType<typeof run>>): SandboxedTestResult => ({ result: r.timedOut ? 'timeout' : r.error ? 'sandbox_error' : r.code === 0 ? 'pass' : 'fail', exitCode: r.code, outputTail: r.output });
    if (input.settings === undefined) return verdict(await run('/bin/sh',['-c',input.command],input,timeoutMs));
    const cli = join(dirname(createRequire(import.meta.url).resolve('@anthropic-ai/sandbox-runtime/package.json')),'dist/cli.js');
    const dir = join(input.dataDir,'sandbox'); await mkdir(dir,{ recursive: true, mode: 0o700 }); await chmod(dir,0o700);
    const file = join(dir,`${input.ticketId}.json`); const fd = await open(file,constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,0o600);
    try { await fd.chmod(0o600); await fd.writeFile(JSON.stringify(input.settings)); } finally { await fd.close(); }
    const srt = (command: string) => [cli,'--settings',file,'-c',command];
    const preflight = await run(process.execPath,srt('true'),input,timeoutMs);
    if (preflight.code !== 0 || preflight.error || preflight.timedOut) return { result: 'sandbox_error', exitCode: preflight.code, outputTail: preflight.output };
    if (input.signal?.aborted) return { result: 'timeout', exitCode: null, outputTail: '测试已中止' };
    return verdict(await run(process.execPath,srt(input.command),input,Math.max(1,deadline - Date.now())));
  } catch (error) { return { result: 'sandbox_error', exitCode: null, outputTail: tailText(Buffer.from(error instanceof Error ? error.message : String(error)).subarray(-TAIL_BYTES)) }; }
}
