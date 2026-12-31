import { constants } from 'node:fs';
import { chmod, mkdir, open } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { platform } from '../platform/index.ts';
export type SandboxedTestResult = { result: 'pass' | 'fail' | 'sandbox_error' | 'timeout'; exitCode: number | null; outputTail: string };
// settings 不给就是 open 档：不进沙盒，直接用 sh 跑（不是登录 shell，PATH 里的垫片不会被挪后）。
// tailBytes：全量测试要从输出里认出挂了哪些文件，失败汇总比默认的 8K 长。
type Input = { command: string; cwd: string; settings?: unknown; env: Record<string,string>; timeoutMs?: number; tailBytes?: number; ticketId: string; dataDir: string; signal?: AbortSignal };
const TAIL_BYTES = 8192;
function tailText(tail: Buffer): string {
  let start = 0; while (start < tail.length && ((tail[start] ?? 0) & 0xc0) === 0x80) start++;
  return tail.subarray(start).toString('utf8');
}
function run(program: string, args: string[], input: Omit<Input,'env'> & { env: NodeJS.ProcessEnv }, timeoutMs: number): Promise<{ code: number | null; output: string; timedOut: boolean; error: boolean }> {
  return new Promise((resolve) => {
    if (input.signal?.aborted) { resolve({ code: null, output: '测试已中止', timedOut: true, error: false }); return; }
    const child = platform.proc.startGroup(program,args,{ cwd: input.cwd, env: input.env, stdio: ['ignore','pipe','pipe'] });
    let tail = Buffer.alloc(0); let timedOut = false; let closed = false; let killed = false; let code: number | null = null; let error = false;
    const max = input.tailBytes ?? TAIL_BYTES;
    const append = (chunk: Buffer) => { tail = chunk.length >= max ? Buffer.from(chunk.subarray(-max)) : Buffer.concat([tail.subarray(Math.max(0,tail.length + chunk.length - max)),chunk]); };
    child.stdout.on('data',append); child.stderr.on('data',append);
    const finish = () => { if (!closed || (timedOut && !killed)) return; clearTimeout(timer); input.signal?.removeEventListener('abort',abort); resolve({ code, output: tailText(tail), timedOut, error }); };
    const abort = () => {
      if (timedOut) return;
      timedOut = true;
      // 即使组长先退出，也要等留下的整组都没了才算完。
      void (child.pid ? platform.proc.terminate(child.pid,250) : Promise.resolve())
        .catch(() => { error = true; append(Buffer.from('无法终止测试进程组')); }).then(() => { killed = true; finish(); });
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
    if (input.settings === undefined) return verdict(await run(platform.shell.sh(),['-c',input.command],{ ...input, env: platform.shell.env(input.env) },timeoutMs));
    const cli = join(dirname(createRequire(import.meta.url).resolve('@anthropic-ai/sandbox-runtime/package.json')),'dist/cli.js');
    const dir = join(input.dataDir,'sandbox'); await mkdir(dir,{ recursive: true, mode: 0o700 }); await chmod(dir,0o700);
    const file = join(dir,`${input.ticketId}.json`); const fd = await open(file,constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | platform.files.noFollow,0o600);
    try { await fd.chmod(0o600); await fd.writeFile(JSON.stringify(input.settings)); } finally { await fd.close(); }
    const srt = (command: string) => [cli,'--settings',file,'-c',command];
    const preflight = await run(process.execPath,srt('true'),input,timeoutMs);
    if (preflight.code !== 0 || preflight.error || preflight.timedOut) return { result: 'sandbox_error', exitCode: preflight.code, outputTail: preflight.output };
    if (input.signal?.aborted) return { result: 'timeout', exitCode: null, outputTail: '测试已中止' };
    return verdict(await run(process.execPath,srt(input.command),input,Math.max(1,deadline - Date.now())));
  } catch (error) { return { result: 'sandbox_error', exitCode: null, outputTail: tailText(Buffer.from(error instanceof Error ? error.message : String(error)).subarray(-TAIL_BYTES)) }; }
}
